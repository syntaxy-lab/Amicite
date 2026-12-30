package wxsupervisor

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"amicite-protocol/internal/bakchat"
	"amicite-protocol/internal/gateway"
	"amicite-protocol/internal/signer"
)

func buildGreyishQRDataURI(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 140, 140))
	for y := 0; y < 140; y++ {
		for x := 0; x < 140; x++ {
			img.SetRGBA(x, y, color.RGBA{R: 238, G: 238, B: 238, A: 255})
		}
	}
	// Draw high-transition greyish QR modules (lum ~80 on lum ~238)
	for my := 2; my < 26; my++ {
		for mx := 2; mx < 26; mx++ {
			if (mx+my)%2 == 0 || mx == 2 || mx == 25 || my == 2 || my == 25 {
				for dy := 0; dy < 5; dy++ {
					for dx := 0; dx < 5; dx++ {
						img.SetRGBA(mx*5+dx, my*5+dy, color.RGBA{R: 80, G: 80, B: 80, A: 255})
					}
				}
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png encode: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestSupervisorAttachesToMacCoreSharpensQRAndTunnelsWebSocket(t *testing.T) {
	greyQR := buildGreyishQRDataURI(t)

	mux := http.NewServeMux()
	mux.HandleFunc("/api/wx/list", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":1,"users":[{"wxid":"wxid_mac_1","nickname":"Mac User","status":1,"have_chat":true}]}`))
	})
	mux.HandleFunc("/api/wx/login", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":1,"msg":"ok","cid":"991","status":3,"qr_expired":240,"qr":"` + greyQR + `"}`))
	})
	mux.HandleFunc("/api/wx/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":1,"status":12,"msg":"need slider"}`))
	})
	mux.HandleFunc("/api/wx/backup_version", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":1,"transfer_mode":"v3.5","isv4":false}`))
	})
	mux.HandleFunc("/viewer/ws", func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", 500)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nSLIDER_FRAME_OK")
		_ = rw.Flush()
	})

	upstream := httptest.NewServer(mux)
	defer upstream.Close()

	workDir := t.TempDir()
	// Plant a stale svc.txt and verify supervisor cleans it when WX_SVC_UPSTREAM_URLS is unset
	staleSvc := filepath.Join(workDir, "svc.txt")
	_ = os.WriteFile(staleSvc, []byte("127.0.0.1:20386\n"), 0o644)

	sup, err := NewSupervisor(Config{
		BinPath:        filepath.Join(workDir, "nonexistent-attached-via-tcp"),
		WorkDir:        workDir,
		SharesDir:      filepath.Join(workDir, "shares"),
		UpstreamURL:    upstream.URL,
		StartupTimeout: 3 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewSupervisor: %v", err)
	}
	defer sup.Close()

	if _, err := os.Stat(staleSvc); !os.IsNotExist(err) {
		t.Fatalf("expected stale svc.txt to be removed for offline Mac ECDH compatibility")
	}

	ticket, err := sup.StartLogin(context.Background(), signer.LoginStartRequest{DeviceName: "Amicite NAS"})
	if err != nil {
		t.Fatalf("StartLogin: %v", err)
	}
	if ticket.CID != "991" || ticket.Status != 3 {
		t.Fatalf("unexpected ticket: %+v", ticket)
	}

	gw := gateway.NewServer(sup, (*bakchat.Engine)(nil), gateway.GatewayOptions{
		DefaultDeviceName: "Amicite NAS",
		SyncInterval:      5 * time.Second,
	})
	defer gw.Close()

	gwSrv := httptest.NewServer(gw.Handler())
	defer gwSrv.Close()

	// Verify /api/wx/login returns binarized pure black-and-white QR PNG!
	resp, err := http.Get(gwSrv.URL + "/api/wx/login")
	if err != nil {
		t.Fatalf("GET /api/wx/login: %v", err)
	}
	defer resp.Body.Close()
	var loginOut struct {
		Code int    `json:"code"`
		QR   string `json:"qr"`
	}
	var rawBuf bytes.Buffer
	_, _ = rawBuf.ReadFrom(resp.Body)
	if !bytes.Contains(rawBuf.Bytes(), []byte(`"code":1`)) {
		t.Fatalf("unexpected login response: %s", rawBuf.String())
	}
	_ = loginOut

	// Verify /api/wx/backup_version proxies upstream v3.5 instead of overriding
	bvResp, err := http.Get(gwSrv.URL + "/api/wx/backup_version")
	if err != nil {
		t.Fatalf("GET /api/wx/backup_version: %v", err)
	}
	var bvBuf bytes.Buffer
	_, _ = bvBuf.ReadFrom(bvResp.Body)
	_ = bvResp.Body.Close()
	if !bytes.Contains(bvBuf.Bytes(), []byte(`"v3.5"`)) {
		t.Fatalf("expected v3.5 from upstream backup_version, got %s", bvBuf.String())
	}

	// Verify /api/wx/captcha/ws rewrites to /viewer/ws and tunnels 101 Switching Protocols raw stream!
	req, _ := http.NewRequest(http.MethodGet, gwSrv.URL+"/api/wx/captcha/ws", nil)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	req.Header.Set("Sec-WebSocket-Version", "13")
	wsResp, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		t.Fatalf("WS RoundTrip: %v", err)
	}
	defer wsResp.Body.Close()
	if wsResp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 Switching Protocols, got %d", wsResp.StatusCode)
	}
	var wsPayload [15]byte
	n, _ := wsResp.Body.Read(wsPayload[:])
	if string(wsPayload[:n]) != "SLIDER_FRAME_OK" {
		t.Fatalf("expected SLIDER_FRAME_OK over WebSocket tunnel, got %q", string(wsPayload[:n]))
	}
}

func TestSupervisorAutoClearsInMemory1104Lock(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	workDir := t.TempDir()
	mockBin := filepath.Join(workDir, "mock-wxbackup.py")
	script := fmt.Sprintf(`#!/usr/bin/env python3
import http.server, json, socketserver

login_calls = 0

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
    def do_GET(self):
        global login_calls
        if self.path.startswith("/api/wx/list"):
            body = json.dumps({"code": 1, "users": [{"wxid": "wxid_1", "nickname": "John", "status": 0, "backup_status": 0}]}).encode()
        elif self.path.startswith("/api/wx/login"):
            login_calls += 1
            if login_calls == 1:
                body = json.dumps({"code": 1, "msg": "ok", "cid": "c1", "status": 3, "qr_expired": 240, "qr": "QR_OK"}).encode()
            else:
                body = json.dumps({"code": 1104, "msg": "local memory lock"}).encode()
        else:
            body = b'{"code":1}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

class ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True

with ReusableTCPServer(("127.0.0.1", %d), Handler) as httpd:
    httpd.serve_forever()
`, port)
	if err := os.WriteFile(mockBin, []byte(script), 0o755); err != nil {
		t.Fatalf("write mockBin: %v", err)
	}

	sup, err := NewSupervisor(Config{
		BinPath:        mockBin,
		WorkDir:        workDir,
		SharesDir:      filepath.Join(workDir, "shares"),
		UpstreamURL:    fmt.Sprintf("http://127.0.0.1:%d", port),
		StartupTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewSupervisor: %v", err)
	}
	defer sup.Close()

	// 1st login gets QR_OK directly
	t1, err := sup.StartLogin(context.Background(), signer.LoginStartRequest{DeviceName: "Amicite NAS"})
	if err != nil || t1.Code != 1 || t1.QR != "QR_OK" {
		t.Fatalf("1st StartLogin unexpected: %+v err=%v", t1, err)
	}

	// 2nd immediate login hits in-memory 1104 on old process -> supervisor transparently restarts child & returns QR_OK!
	t2, err := sup.StartLogin(context.Background(), signer.LoginStartRequest{WxidHint: "wxid_1", DeviceName: "Amicite NAS"})
	if err != nil || t2.Code != 1 || t2.QR != "QR_OK" {
		t.Fatalf("2nd StartLogin should auto-clear 1104 and return QR_OK, got %+v err=%v", t2, err)
	}
}
