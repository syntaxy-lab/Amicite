package gateway

import (
	"bufio"
	"bytes"
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"amicite-protocol/internal/bakchat"
	"amicite-protocol/internal/signer"
)

type mockArchiveAndCastSigner struct {
	*signer.MemoryMockSigner
	sessions []signer.ArchiveSession
	messages map[string][]signer.ArchiveMessage

	mu     sync.Mutex
	inputs []signer.ScreencastInputEvent
}

func (m *mockArchiveAndCastSigner) ListArchiveSessions(_ string) []signer.ArchiveSession {
	return m.sessions
}

func (m *mockArchiveAndCastSigner) QueryArchiveMessages(_, sess string, page, size int) ([]signer.ArchiveMessage, int) {
	list := m.messages[sess]
	paged := paginateSlice(list, page, size)
	return paged, len(list)
}

func (m *mockArchiveAndCastSigner) ScreencastRunning() bool { return true }
func (m *mockArchiveAndCastSigner) StopScreencast()         {}

func (m *mockArchiveAndCastSigner) CaptureScreencastJPEG(_ context.Context) ([]byte, int, int, error) {
	img := image.NewRGBA(image.Rect(0, 0, 24, 24))
	img.SetRGBA(5, 5, color.RGBA{R: 20, G: 180, B: 90, A: 255})
	var buf bytes.Buffer
	_ = jpeg.Encode(&buf, img, &jpeg.Options{Quality: 75})
	return buf.Bytes(), 24, 24, nil
}

func (m *mockArchiveAndCastSigner) DispatchScreencastInput(_ context.Context, evt signer.ScreencastInputEvent) error {
	m.mu.Lock()
	m.inputs = append(m.inputs, evt)
	m.mu.Unlock()
	return nil
}

func TestLockFreeListAsyncDeletePrewarmAndSvcSign(t *testing.T) {
	mockSig := signer.NewMemoryMockSigner()
	mockSig.Accounts = []signer.AccountRecord{
		{
			Wxid:     "wxid_slow_nas_user",
			Nickname: "John Tao",
			Alias:    "JohnTao2004",
			Status:   1,
		},
	}
	mockSig.LoginDelay = 300 * time.Millisecond
	mockSig.DeleteDelay = 700 * time.Millisecond

	engine := bakchat.NewEngine(t.TempDir())
	gw := NewServer(mockSig, engine, GatewayOptions{
		DefaultDeviceName: "john's MacBook Air",
		SyncInterval:      10 * time.Second,
		EnableAutoPrewarm: false,
	})
	defer gw.Close()
	if err := gw.RefreshAccountsNow(context.Background()); err != nil {
		t.Fatalf("RefreshAccountsNow failed: %v", err)
	}

	ts := httptest.NewServer(gw.Handler())
	defer ts.Close()

	// 1. Sub-millisecond lock-free /api/wx/list
	t0 := time.Now()
	resp, err := http.Get(ts.URL + "/api/wx/list")
	if err != nil {
		t.Fatalf("GET /api/wx/list failed: %v", err)
	}
	var listBody struct {
		Code  int                    `json:"code"`
		Users []signer.AccountRecord `json:"users"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&listBody)
	_ = resp.Body.Close()
	if elapsed := time.Since(t0); elapsed > 30*time.Millisecond {
		t.Fatalf("expected ultra-fast /api/wx/list, took %v", elapsed)
	}
	if len(listBody.Users) != 1 || listBody.Users[0].Wxid != "wxid_slow_nas_user" {
		t.Fatalf("unexpected users: %+v", listBody.Users)
	}

	// 2. Async instant delete (<30ms) even though upstream DeleteDelay is 700ms,
	//    and immediate /api/wx/list must return empty without blocking!
	delStart := time.Now()
	delResp, err := http.Get(ts.URL + "/api/wx/del?w=wxid_slow_nas_user")
	if err != nil {
		t.Fatalf("GET /api/wx/del failed: %v", err)
	}
	_ = delResp.Body.Close()
	if delElapsed := time.Since(delStart); delElapsed > 50*time.Millisecond {
		t.Fatalf("expected instant async delete <50ms, took %v", delElapsed)
	}

	listStart := time.Now()
	resp2, err := http.Get(ts.URL + "/api/wx/list")
	if err != nil {
		t.Fatalf("post-delete list failed: %v", err)
	}
	_ = json.NewDecoder(resp2.Body).Decode(&listBody)
	_ = resp2.Body.Close()
	if listElapsed := time.Since(listStart); listElapsed > 30*time.Millisecond {
		t.Fatalf("expected non-blocking post-delete list <30ms, took %v", listElapsed)
	}
	if len(listBody.Users) != 0 {
		t.Fatalf("expected 0 users immediately after delete tombstone, got %d", len(listBody.Users))
	}

	// 3. Background QR Prewarm -> instant (<15ms) login QR hit despite 300ms LoginDelay
	pwResp, err := http.Get(ts.URL + "/api/wx/login?prewarm=1")
	if err != nil {
		t.Fatalf("prewarm request failed: %v", err)
	}
	_ = pwResp.Body.Close()
	time.Sleep(360 * time.Millisecond)

	loginStart := time.Now()
	loginResp, err := http.Get(ts.URL + "/api/wx/login?device_name=john%27s+MacBook+Air")
	if err != nil {
		t.Fatalf("login request failed: %v", err)
	}
	var ticket signer.LoginTicket
	_ = json.NewDecoder(loginResp.Body).Decode(&ticket)
	_ = loginResp.Body.Close()
	if loginElapsed := time.Since(loginStart); loginElapsed > 30*time.Millisecond {
		t.Fatalf("expected prewarmed QR hit <30ms, took %v", loginElapsed)
	}
	if ticket.Code != 1 || ticket.QR != "NATIVE_PREWARM_QR_1" {
		t.Fatalf("unexpected prewarmed ticket: %+v", ticket)
	}

	// 4. Embedded /svc/user/info signature check: md5(json + "00163e1ca9ed")[5:10] + json
	svcResp, err := http.Post(ts.URL+"/svc/user/info", "application/json", bytes.NewBufferString(`{"wxid":"wxid_1"}`))
	if err != nil {
		t.Fatalf("POST /svc/user/info failed: %v", err)
	}
	svcRaw, _ := io.ReadAll(svcResp.Body)
	_ = svcResp.Body.Close()
	if len(svcRaw) < 10 {
		t.Fatalf("svc response too short: %s", string(svcRaw))
	}
	prefix := string(svcRaw[:5])
	jsonPart := string(svcRaw[5:])
	sum := md5.Sum([]byte(jsonPart + signer.SvcRspSignSalt))
	expectedPrefix := hex.EncodeToString(sum[:])[5:10]
	if prefix != expectedPrefix {
		t.Fatalf("svc signature mismatch: got %q want %q", prefix, expectedPrefix)
	}
}

func TestArchiveReaderEndpointsAndWebSocketScreencast(t *testing.T) {
	sig := &mockArchiveAndCastSigner{
		MemoryMockSigner: signer.NewMemoryMockSigner(),
		sessions: []signer.ArchiveSession{
			{Wxid: "wxid_peer1", Nickname: "Peer One", Total: 2, EndTime: 1735500020, DisplayContent: "开源万岁"},
		},
		messages: map[string][]signer.ArchiveMessage{
			"wxid_peer1": {
				{ID: "1", Session: "wxid_peer1", Speak: "wxid_peer1", MsgType: 1, CreateTime: 1735500010, Content: "第一条"},
				{ID: "2", Session: "wxid_peer1", Speak: "wxid_me", IsSelf: true, MsgType: 1, CreateTime: 1735500020, Content: "开源万岁"},
			},
		},
	}

	gw := NewServer(sig, bakchat.NewEngine(t.TempDir()), GatewayOptions{SyncInterval: 30 * time.Second})
	defer gw.Close()
	ts := httptest.NewServer(gw.Handler())
	defer ts.Close()

	// 1. /api/msg/sess_list & /api/msg/sess_chat served from ArchiveReader
	sResp, err := http.Get(ts.URL + "/api/msg/sess_list?w=wxid_me&page=1&size=20")
	if err != nil {
		t.Fatal(err)
	}
	var sessDoc struct {
		Code  int                     `json:"code"`
		Total int                     `json:"total"`
		Sess  []signer.ArchiveSession `json:"sess"`
	}
	_ = json.NewDecoder(sResp.Body).Decode(&sessDoc)
	_ = sResp.Body.Close()
	if sessDoc.Code != 1 || sessDoc.Total != 1 || sessDoc.Sess[0].Wxid != "wxid_peer1" {
		t.Fatalf("unexpected sess_list response: %+v", sessDoc)
	}

	cResp, err := http.Get(ts.URL + "/api/msg/sess_chat?w=wxid_me&sess=wxid_peer1&page=1&size=20")
	if err != nil {
		t.Fatal(err)
	}
	var chatDoc struct {
		Code  int                     `json:"code"`
		Total int                     `json:"total"`
		Chats []signer.ArchiveMessage `json:"chats"`
	}
	_ = json.NewDecoder(cResp.Body).Decode(&chatDoc)
	_ = cResp.Body.Close()
	if chatDoc.Code != 1 || chatDoc.Total != 2 || chatDoc.Chats[1].Content != "开源万岁" {
		t.Fatalf("unexpected sess_chat response: %+v", chatDoc)
	}

	// 2. /api/capture/status + RFC 6455 WebSocket /viewer/ws frame & mouse dispatch
	stResp, err := http.Get(ts.URL + "/api/capture/status")
	if err != nil {
		t.Fatal(err)
	}
	var capSt struct {
		Code    int  `json:"code"`
		Running bool `json:"running"`
	}
	_ = json.NewDecoder(stResp.Body).Decode(&capSt)
	_ = stResp.Body.Close()
	if capSt.Code != 1 || !capSt.Running {
		t.Fatalf("expected capture status running=true, got %+v", capSt)
	}

	hostPort := strings.TrimPrefix(ts.URL, "http://")
	conn, err := net.DialTimeout("tcp", hostPort, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	req := "GET /viewer/ws HTTP/1.1\r\n" +
		"Host: " + hostPort + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}

	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		t.Fatalf("expected 101 Switching Protocols, got %q (err=%v)", statusLine, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil || line == "\r\n" {
			break
		}
	}

	// Read first server frame (unmasked text JSON with JPEG base64)
	var fh [2]byte
	if _, err := io.ReadFull(br, fh[:]); err != nil {
		t.Fatal(err)
	}
	payLen := int(fh[1] & 0x7f)
	if payLen == 126 {
		var ext [2]byte
		_, _ = io.ReadFull(br, ext[:])
		payLen = int(binary.BigEndian.Uint16(ext[:]))
	}
	frameJSON := make([]byte, payLen)
	if _, err := io.ReadFull(br, frameJSON); err != nil {
		t.Fatal(err)
	}
	var frameMsg struct {
		Type string `json:"type"`
		Data string `json:"data"`
	}
	if err := json.Unmarshal(frameJSON, &frameMsg); err != nil || frameMsg.Type != "frame" {
		t.Fatalf("unexpected ws frame msg: %s (err=%v)", string(frameJSON), err)
	}
	rawJPEG, err := base64.StdEncoding.DecodeString(frameMsg.Data)
	if err != nil || len(rawJPEG) < 32 {
		t.Fatalf("invalid JPEG base64 in ws frame: %v", err)
	}

	// Send masked client mouse click frame
	mousePayload := []byte(`{"type":"mouse","event":"mousePressed","x":120,"y":240,"button":"left","clickCount":1}`)
	mask := [4]byte{0x12, 0x34, 0x56, 0x78}
	var clientFrame bytes.Buffer
	clientFrame.WriteByte(0x81)
	clientFrame.WriteByte(0x80 | byte(len(mousePayload)))
	clientFrame.Write(mask[:])
	for i, b := range mousePayload {
		clientFrame.WriteByte(b ^ mask[i&3])
	}
	if _, err := conn.Write(clientFrame.Bytes()); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		sig.mu.Lock()
		n := len(sig.inputs)
		sig.mu.Unlock()
		if n > 0 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("expected mousePressed input event to be dispatched via WebSocket")
}

func TestLogoutWaitsForUpstreamAndReportsFailure(t *testing.T) {
	var modeMu sync.Mutex
	logoutCode := 1
	stillOnline := false
	logoutCalled := 0

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		modeMu.Lock()
		c := logoutCode
		online := stillOnline
		modeMu.Unlock()

		switch r.URL.Path {
		case "/api/wx/logout":
			modeMu.Lock()
			logoutCalled++
			modeMu.Unlock()
			time.Sleep(80 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": c, "msg": "mock logout"})
		case "/api/wx/list":
			st := 0
			if online {
				st = 1
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 1,
				"users": []map[string]any{
					{"wxid": "wxid_logout_test", "nickname": "Alice", "status": st},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	sig := signer.NewUpstreamBridgeSigner("test-upstream", upstream.URL)
	gw := NewServer(sig, bakchat.NewEngine(t.TempDir()), GatewayOptions{SyncInterval: 30 * time.Second})
	defer gw.Close()
	ts := httptest.NewServer(gw.Handler())
	defer ts.Close()

	// Case 1: upstream returns code=0 -> gateway must NOT fake code=1
	modeMu.Lock()
	logoutCode = 0
	stillOnline = true
	modeMu.Unlock()

	resp, err := http.Get(ts.URL + "/api/wx/logout?w=wxid_logout_test")
	if err != nil {
		t.Fatal(err)
	}
	var body struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	_ = resp.Body.Close()
	if body.Code != 0 {
		t.Fatalf("expected code=0 when upstream logout fails, got %+v", body)
	}
	if logoutCalled != 1 {
		t.Fatalf("expected synchronous upstream logout call before response, got %d", logoutCalled)
	}

	// Case 2: upstream returns code=1 AND list shows status=0 -> success
	modeMu.Lock()
	logoutCode = 1
	stillOnline = false
	modeMu.Unlock()

	resp2, err := http.Get(ts.URL + "/api/wx/logout?w=wxid_logout_test")
	if err != nil {
		t.Fatal(err)
	}
	_ = json.NewDecoder(resp2.Body).Decode(&body)
	_ = resp2.Body.Close()
	if body.Code != 1 {
		t.Fatalf("expected code=1 when upstream logout succeeds and status=0, got %+v", body)
	}
}
