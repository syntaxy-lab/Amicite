package gateway

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"amicite-protocol/internal/signer"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

type wsConn struct {
	conn net.Conn
	br   *bufio.Reader
	wmu  sync.Mutex
}

func upgradeWebSocket(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	if !strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") ||
		!strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "websocket upgrade required", http.StatusBadRequest)
		return nil, errors.New("not a websocket upgrade")
	}
	wsKey := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if wsKey == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, errors.New("missing Sec-WebSocket-Key")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return nil, errors.New("hijacking unsupported")
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}

	h := sha1.New()
	h.Write([]byte(wsKey + wsGUID))
	accept := base64.StdEncoding.EncodeToString(h.Sum(nil))

	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := rw.WriteString(resp); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return &wsConn{conn: conn, br: rw.Reader}, nil
}

func (c *wsConn) Close() error {
	return c.conn.Close()
}

func (c *wsConn) WriteTextJSON(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeFrame(0x1, payload)
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()

	var hdr [10]byte
	hdr[0] = 0x80 | (opcode & 0x0f) // FIN=1
	hdrLen := 2
	n := len(payload)
	switch {
	case n <= 125:
		hdr[1] = byte(n)
	case n <= 65535:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hdrLen = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hdrLen = 10
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.conn.Write(hdr[:hdrLen]); err != nil {
		return err
	}
	if n > 0 {
		_, err := c.conn.Write(payload)
		return err
	}
	return nil
}

func (c *wsConn) readClientTextFrame() ([]byte, error) {
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return nil, err
		}
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		length := uint64(hdr[1] & 0x7f)

		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > 1024*1024 {
			return nil, errors.New("ws frame too large")
		}
		var maskKey [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
				return nil, err
			}
		}
		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(c.br, payload); err != nil {
				return nil, err
			}
		}
		if masked {
			for i := range payload {
				payload[i] ^= maskKey[i&3]
			}
		}
		switch opcode {
		case 0x1, 0x2: // Text or Binary
			return payload, nil
		case 0x8: // Close
			_ = c.writeFrame(0x8, nil)
			return nil, io.EOF
		case 0x9: // Ping -> Pong
			_ = c.writeFrame(0xA, payload)
		case 0xA: // Pong
			continue
		}
	}
}

func (s *Server) handleViewerWS(w http.ResponseWriter, r *http.Request) {
	caster, ok := s.signer.(signer.ScreencastProvider)
	if !ok {
		if rawUpstream := s.signer.UpstreamBaseURL(); rawUpstream != "" {
			s.proxyUpstreamWebSocket(w, r, rawUpstream)
			return
		}
		http.Error(w, "screencast not available", http.StatusServiceUnavailable)
		return
	}

	ws, err := upgradeWebSocket(w, r)
	if err != nil {
		return
	}
	defer ws.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Reader goroutine: forwards mouse & keyboard events to Xvfb via xdotool
	go func() {
		defer cancel()
		for {
			msg, err := ws.readClientTextFrame()
			if err != nil {
				return
			}
			var evt signer.ScreencastInputEvent
			if json.Unmarshal(msg, &evt) == nil && evt.Type != "" {
				ictx, icancel := context.WithTimeout(ctx, 1500*time.Millisecond)
				_ = caster.DispatchScreencastInput(ictx, evt)
				icancel()
			}
		}
	}()

	ticker := time.NewTicker(160 * time.Millisecond) // ~6 FPS crisp JPEG screencast
	defer ticker.Stop()

	sendCurrentFrame := func() bool {
		if !caster.ScreencastRunning() {
			_ = ws.WriteTextJSON(map[string]any{
				"type":    "error",
				"message": "not running",
			})
			return true
		}
		fctx, fcancel := context.WithTimeout(ctx, 1200*time.Millisecond)
		jpegBytes, width, height, err := caster.CaptureScreencastJPEG(fctx)
		fcancel()
		if err != nil || len(jpegBytes) == 0 {
			return true
		}
		err = ws.WriteTextJSON(map[string]any{
			"type": "frame",
			"data": base64.StdEncoding.EncodeToString(jpegBytes),
			"metadata": map[string]any{
				"deviceWidth":  width,
				"deviceHeight": height,
			},
		})
		return err == nil
	}

	if !sendCurrentFrame() {
		return
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-s.stopCh:
			return
		case <-ticker.C:
			if !sendCurrentFrame() {
				return
			}
		}
	}
}

func (s *Server) proxyUpstreamWebSocket(w http.ResponseWriter, r *http.Request, rawUpstream string) {
	parsed, err := url.Parse(rawUpstream)
	if err != nil || parsed.Host == "" {
		http.Error(w, "invalid upstream URL", http.StatusBadGateway)
		return
	}
	targetHost := parsed.Host
	if !strings.Contains(targetHost, ":") {
		targetHost += ":80"
	}
	upConn, err := net.DialTimeout("tcp", targetHost, 5*time.Second)
	if err != nil {
		http.Error(w, "upstream screencast unreachable", http.StatusBadGateway)
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upConn.Close()
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, clientBuf, err := hj.Hijack()
	if err != nil {
		_ = upConn.Close()
		return
	}

	outReq := r.Clone(context.Background())
	if outReq.URL.Path == "/api/wx/captcha/ws" {
		outReq.URL.Path = "/viewer/ws"
	}
	outReq.Host = parsed.Host
	outReq.RequestURI = ""
	if err := outReq.Write(upConn); err != nil {
		_ = upConn.Close()
		_ = clientConn.Close()
		return
	}
	if clientBuf != nil && clientBuf.Reader.Buffered() > 0 {
		buffered := make([]byte, clientBuf.Reader.Buffered())
		n, _ := clientBuf.Read(buffered)
		if n > 0 {
			_, _ = upConn.Write(buffered[:n])
		}
	}

	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(upConn, clientConn)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(clientConn, upConn)
		done <- struct{}{}
	}()
	<-done
	_ = upConn.Close()
	_ = clientConn.Close()
}
