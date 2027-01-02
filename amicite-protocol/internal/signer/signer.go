package signer

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	SvcReqSignSalt = "cf6ed5a0"
	SvcRspSignSalt = "00163e1ca9ed"
	VipExpireUnix  = int64(4102444800) // 2100-01-01T00:00:00Z
)

// SignSvcResponse formats and signs a JSON payload matching WxBackup's validRsp contract:
// md5(json + "00163e1ca9ed")[5:10] + json.
func SignSvcResponse(payload map[string]any) ([]byte, error) {
	rawJSON, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	sum := md5.Sum([]byte(string(rawJSON) + SvcRspSignSalt))
	prefix := hex.EncodeToString(sum[:])[5:10]
	out := make([]byte, 5+len(rawJSON))
	copy(out[:5], prefix)
	copy(out[5:], rawJSON)
	return out, nil
}

func BuildLocalSvcPayload(apiPath string, reqBody map[string]any) map[string]any {
	nowSec := time.Now().Unix()
	if u, ok := reqBody["unixtime"].(float64); ok && u > 1_000_000_000 {
		nowSec = int64(u)
	}
	wxid, _ := reqBody["wxid"].(string)
	wxid = strings.TrimSpace(wxid)

	unlimitedUser := func(id string) map[string]any {
		return map[string]any{
			"code":           1,
			"msg":            "ok",
			"time":           nowSec,
			"text":           "",
			"wxid":           id,
			"vip":            1,
			"vip_expire":     VipExpireUnix,
			"free_count":     999999,
			"free_expire":    VipExpireUnix,
			"device_version": "",
			"can_use":        true,
			"can_backup":     true,
			"can_restore":    true,
		}
	}

	switch strings.Trim(apiPath, "/") {
	case "user/info", "user/setUserinfo", "user/autoLogin":
		return unlimitedUser(wxid)
	case "user/infos":
		var ids []string
		for _, key := range []string{"wxids", "ids"} {
			if arr, ok := reqBody[key].([]any); ok {
				for _, item := range arr {
					if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
						ids = append(ids, strings.TrimSpace(s))
					}
				}
				break
			}
		}
		items := make([]map[string]any, 0, len(ids))
		for _, id := range ids {
			items = append(items, unlimitedUser(id))
		}
		return map[string]any{
			"code":  1,
			"msg":   "ok",
			"time":  nowSec,
			"users": items,
			"list":  items,
		}
	case "app/freq":
		return map[string]any{
			"code":      1,
			"msg":       "ok",
			"time":      nowSec,
			"freq_time": 0,
			"count":     0,
			"api_count": 0,
		}
	case "app/update":
		return map[string]any{
			"code":      1,
			"msg":       "ok",
			"time":      nowSec,
			"is_update": false,
			"isupdate":  false,
		}
	default:
		return map[string]any{
			"code":        1,
			"msg":         "ok",
			"time":        nowSec,
			"can_use":     true,
			"can_backup":  true,
			"can_restore": true,
		}
	}
}

type AccountRecord struct {
	Wxid          string  `json:"wxid"`
	Nickname      string  `json:"nickname"`
	Alias         string  `json:"alias,omitempty"`
	Head          string  `json:"head,omitempty"`
	Status        int     `json:"status"`
	BackupStatus  int     `json:"backup_status"`
	BackupMsg     string  `json:"backup_msg,omitempty"`
	BackupProc    float64 `json:"backup_proc,omitempty"`
	Proc1         float64 `json:"proc1,omitempty"`
	Proc2         float64 `json:"proc2,omitempty"`
	Proc3         float64 `json:"proc3,omitempty"`
	Speed         float64 `json:"speed,omitempty"`
	RemainingTime int64   `json:"remaining_time,omitempty"`
	Index         int64   `json:"index,omitempty"`
	Total         int64   `json:"total,omitempty"`
	TransferMode  string  `json:"transfer_mode,omitempty"`
	HaveChat      bool    `json:"have_chat"`
	LastTime      int64   `json:"last_time,omitempty"`
	LastSize      int64   `json:"last_size,omitempty"`
}

type LoginStartRequest struct {
	WxidHint   string
	DeviceName string
}

type LoginTicket struct {
	Code       int    `json:"code"`
	Msg        string `json:"msg"`
	CID        string `json:"cid"`
	QR         string `json:"qr,omitempty"`
	QRExpired  int    `json:"qr_expired,omitempty"`
	Status     int    `json:"status"`
	FreqQRTime int    `json:"freq_qr_time,omitempty"`
}

type LoginPollResult struct {
	Code      int    `json:"code"`
	Status    int    `json:"status"`
	Msg       string `json:"msg,omitempty"`
	Err       string `json:"err,omitempty"`
	QR        string `json:"qr,omitempty"`
	QRExpired int    `json:"qr_expired,omitempty"`
	Wxid      string `json:"wxid,omitempty"`
	Nickname  string `json:"nickname,omitempty"`
	Alias     string `json:"alias,omitempty"`
	Head      string `json:"head,omitempty"`
}

type ArchiveSession struct {
	Wxid           string `json:"wxid"`
	Nickname       string `json:"nickname"`
	Remark         string `json:"remark,omitempty"`
	Alias          string `json:"alias,omitempty"`
	Head           string `json:"head,omitempty"`
	IsGroup        bool   `json:"isgroup"`
	ContactType    int    `json:"contact_type"`
	Total          int    `json:"total"`
	EndTime        int64  `json:"end_time"`
	DisplayContent string `json:"display_content"`
	SizeBytes      int64  `json:"size_bytes,omitempty"`
}

type ArchiveMessage struct {
	ID         string `json:"id"`
	NewMsgID   string `json:"new_msgid,omitempty"`
	Session    string `json:"session"`
	Speak      string `json:"speak"`
	SpeakName  string `json:"speak_name,omitempty"`
	IsSelf     bool   `json:"is_self"`
	MsgType         int32    `json:"msg_type"`
	SubType         string   `json:"sub_type,omitempty"`
	CreateTime      int64    `json:"create_time"`
	Content         string   `json:"content"`
	MediaURL        string   `json:"src,omitempty"`
	MediaWidth      int      `json:"media_width,omitempty"`
	MediaHeight     int      `json:"media_height,omitempty"`
	Duration        int      `json:"duration,omitempty"`
	FileName        string   `json:"file_name,omitempty"`
	FileSize        int64    `json:"file_size,omitempty"`
	FileExt         string   `json:"file_ext,omitempty"`
	LinkTitle       string   `json:"link_title,omitempty"`
	LinkDesc        string   `json:"link_desc,omitempty"`
	LinkURL         string   `json:"link_url,omitempty"`
	LinkSource      string   `json:"link_source,omitempty"`
	QuoteSender     string   `json:"quote_sender,omitempty"`
	QuoteContent    string   `json:"quote_content,omitempty"`
	LocationLabel   string   `json:"location_label,omitempty"`
	LocationAddress string   `json:"location_address,omitempty"`
	LocationLat     *float64 `json:"location_lat,omitempty"`
	LocationLng     *float64 `json:"location_lng,omitempty"`
	Amount          string   `json:"amount,omitempty"`
	TransferStatus  string   `json:"transfer_status,omitempty"`
}

// ArchiveReader is an optional interface implemented by signers that directly decrypt local
// desktop WeChat 4.x SQLCipher 4 databases (contact.db + message_*.db + -wal) without phone BakChat push.
type ArchiveReader interface {
	ListArchiveSessions(wxid string) []ArchiveSession
	QueryArchiveMessages(wxid, sess string, page, size int) ([]ArchiveMessage, int)
}

type BackupTriggerResult struct {
	TransferMode string `json:"transfer_mode"`
	Sessions     int    `json:"sessions"`
	Messages     int64  `json:"messages"`
	LastTime     int64  `json:"last_time"`
	LastSize     int64  `json:"last_size"`
	HaveChat     bool   `json:"have_chat"`
	KeyRequired  bool   `json:"key_required,omitempty"`
	BackupMsg    string `json:"backup_msg"`
}

// BackupTriggerProvider is an optional interface implemented by desktop/headless WeChat 4.x signers
// supporting active PC-side incremental DB + WAL sync triggers (`/api/wx/backup`) and key configuration.
type BackupTriggerProvider interface {
	DefaultTransferMode() string
	TriggerIncrementalSync(ctx context.Context, wxid string) (*BackupTriggerResult, error)
	ConfigureAccountKey(wxid, passphraseHex, rawKeyHex string) (verifiedDBs int, err error)
}

type ScreencastInputEvent struct {
	Type       string  `json:"type"`
	Event      string  `json:"event"`
	X          float64 `json:"x"`
	Y          float64 `json:"y"`
	Button     string  `json:"button"`
	ClickCount int     `json:"clickCount"`
	Key        string  `json:"key"`
}

// ScreencastProvider is an optional interface implemented by headless X11 signers (xwechat.Host)
// to support interactive security slider / verification screencasting over /viewer/ws.
type ScreencastProvider interface {
	ScreencastRunning() bool
	StopScreencast()
	CaptureScreencastJPEG(ctx context.Context) (jpegBytes []byte, width int, height int, err error)
	DispatchScreencastInput(ctx context.Context, evt ScreencastInputEvent) error
}

// AuthSigner abstracts WeChat client attestation & login signaling away from the high-speed control/BakChat engine.
type AuthSigner interface {
	Name() string
	UpstreamBaseURL() string
	ListAccounts(ctx context.Context) ([]AccountRecord, error)
	StartLogin(ctx context.Context, req LoginStartRequest) (*LoginTicket, error)
	PollLogin(ctx context.Context, cid string, wxidHint string) (*LoginPollResult, error)
	Logout(ctx context.Context, wxid string) error
	DeleteAccount(ctx context.Context, wxid string) error
}

// UpstreamBridgeSigner connects to an upstream signing/client host over a persistent Keep-Alive connection pool.
type UpstreamBridgeSigner struct {
	name    string
	baseURL string
	client  *http.Client
}

func NewUpstreamBridgeSigner(name, baseURL string) *UpstreamBridgeSigner {
	tr := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   4 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		MaxIdleConns:          32,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	return &UpstreamBridgeSigner{
		name:    name,
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		client: &http.Client{
			Transport: tr,
			Timeout:   45 * time.Second,
		},
	}
}

func NewHeadlessWeChat4Signer(ipcBaseURL string) *UpstreamBridgeSigner {
	return NewUpstreamBridgeSigner("headless-wechat4-ipc", ipcBaseURL)
}

func (s *UpstreamBridgeSigner) Name() string {
	return s.name
}

func (s *UpstreamBridgeSigner) UpstreamBaseURL() string {
	return s.baseURL
}

func (s *UpstreamBridgeSigner) doJSON(ctx context.Context, pathAndQuery string, headers map[string]string, out any) error {
	if s.baseURL == "" {
		return fmt.Errorf("signer %s: upstream URL not configured", s.name)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.baseURL+pathAndQuery, nil)
	if err != nil {
		return err
	}
	for k, v := range headers {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("signer %s HTTP %d: %s", s.name, resp.StatusCode, string(body))
	}
	if out != nil {
		return json.Unmarshal(body, out)
	}
	return nil
}

func asInt64(v any) int64 {
	switch x := v.(type) {
	case float64:
		return int64(x)
	case int64:
		return x
	case int:
		return int64(x)
	case string:
		var n int64
		_, _ = fmt.Sscanf(strings.TrimSpace(x), "%d", &n)
		return n
	default:
		return 0
	}
}

func asFloat64(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case string:
		var f float64
		_, _ = fmt.Sscanf(strings.TrimSpace(x), "%f", &f)
		return f
	default:
		return 0
	}
}

func asBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0
	case int:
		return x != 0
	case string:
		t := strings.ToLower(strings.TrimSpace(x))
		return t == "1" || t == "true" || t == "yes"
	default:
		return false
	}
}

func (s *UpstreamBridgeSigner) ListAccounts(ctx context.Context) ([]AccountRecord, error) {
	var raw map[string]any
	if err := s.doJSON(ctx, "/api/wx/list", nil, &raw); err != nil {
		return nil, err
	}
	code := asInt(raw["code"])
	if code != 1 {
		return nil, fmt.Errorf("signer list code=%d", code)
	}
	rawUsers, _ := raw["users"].([]any)
	out := make([]AccountRecord, 0, len(rawUsers))
	for _, item := range rawUsers {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		wxid := strings.TrimSpace(asString(m["wxid"]))
		if wxid == "" {
			continue
		}
		nick := strings.TrimSpace(asString(m["nickname"]))
		if nick == "" {
			nick = wxid
		}
		out = append(out, AccountRecord{
			Wxid:          wxid,
			Nickname:      nick,
			Alias:         strings.TrimSpace(asString(m["alias"])),
			Head:          strings.TrimSpace(asString(m["head"])),
			Status:        asInt(m["status"]),
			BackupStatus:  asInt(m["backup_status"]),
			BackupMsg:     strings.TrimSpace(asString(m["backup_msg"])),
			BackupProc:    asFloat64(m["backup_proc"]),
			Proc1:         asFloat64(m["proc1"]),
			Proc2:         asFloat64(m["proc2"]),
			Proc3:         asFloat64(m["proc3"]),
			Speed:         asFloat64(m["speed"]),
			RemainingTime: asInt64(m["remaining_time"]),
			Index:         asInt64(m["index"]),
			Total:         asInt64(m["total"]),
			TransferMode:  strings.TrimSpace(asString(m["transfer_mode"])),
			HaveChat:      asBool(m["have_chat"]),
			LastTime:      asInt64(m["last_time"]),
			LastSize:      asInt64(m["last_size"]),
		})
	}
	return out, nil
}

func (s *UpstreamBridgeSigner) StartLogin(ctx context.Context, req LoginStartRequest) (*LoginTicket, error) {
	q := url.Values{}
	if req.WxidHint != "" {
		q.Set("w", req.WxidHint)
	}
	if req.DeviceName != "" {
		q.Set("device_name", req.DeviceName)
	}
	endpoint := "/api/wx/login"
	if len(q) > 0 {
		endpoint += "?" + q.Encode()
	}
	headers := map[string]string{}
	if asciiName := sanitizeASCIIHeader(req.DeviceName); asciiName != "" {
		headers["X-Trim-Username"] = asciiName
	}
	var raw map[string]any
	if err := s.doJSON(ctx, endpoint, headers, &raw); err != nil {
		return nil, err
	}
	t := &LoginTicket{
		Code:       asInt(raw["code"]),
		Msg:        asString(raw["msg"]),
		CID:        asString(raw["cid"]),
		QR:         asString(raw["qr"]),
		QRExpired:  asInt(raw["qr_expired"]),
		Status:     asInt(raw["status"]),
		FreqQRTime: asInt(raw["freq_qr_time"]),
	}
	return t, nil
}

func (s *UpstreamBridgeSigner) PollLogin(ctx context.Context, cid string, wxidHint string) (*LoginPollResult, error) {
	q := url.Values{}
	q.Set("cid", cid)
	if wxidHint != "" {
		q.Set("w", wxidHint)
	}
	var raw map[string]any
	if err := s.doJSON(ctx, "/api/wx/status?"+q.Encode(), nil, &raw); err != nil {
		return nil, err
	}
	res := &LoginPollResult{
		Code:      asInt(raw["code"]),
		Status:    asInt(raw["status"]),
		Msg:       asString(raw["msg"]),
		Err:       asString(raw["err"]),
		QR:        asString(raw["qr"]),
		QRExpired: asInt(raw["qr_expired"]),
		Wxid:      asString(raw["wxid"]),
		Nickname:  asString(raw["nickname"]),
		Alias:     asString(raw["alias"]),
		Head:      asString(raw["head"]),
	}
	if res.Wxid == "" {
		res.Wxid = asString(raw["w"])
	}
	return res, nil
}

func (s *UpstreamBridgeSigner) Logout(ctx context.Context, wxid string) error {
	var raw map[string]any
	if err := s.doJSON(ctx, "/api/wx/logout?w="+url.QueryEscape(wxid), nil, &raw); err != nil {
		return err
	}
	if rawCode, exists := raw["code"]; exists {
		code := asInt(rawCode)
		if code != 1 && code != 1102 && code != 1103 {
			msg := strings.TrimSpace(asString(raw["msg"]))
			if msg == "" {
				msg = fmt.Sprintf("upstream logout failed (code=%d)", code)
			}
			return fmt.Errorf("signer %s logout code=%d: %s", s.name, code, msg)
		}
	}
	return nil
}

func (s *UpstreamBridgeSigner) DeleteAccount(ctx context.Context, wxid string) error {
	return s.doJSON(ctx, "/api/wx/del?w="+url.QueryEscape(wxid), nil, nil)
}

func sanitizeASCIIHeader(s string) string {
	s = strings.NewReplacer("\u2018", "'", "\u2019", "'", "\u201c", `"`, "\u201d", `"`).Replace(strings.TrimSpace(s))
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return ""
		}
	}
	return s
}

func asString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return fmt.Sprintf("%.0f", x)
	case json.Number:
		return x.String()
	default:
		return ""
	}
}

func asInt(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case string:
		var n int
		_, _ = fmt.Sscanf(x, "%d", &n)
		return n
	default:
		return 0
	}
}

// MemoryMockSigner provides a deterministic offline signer for unit testing and standalone BakChat testing.
type MemoryMockSigner struct {
	mu          sync.Mutex
	Accounts    []AccountRecord
	LoginDelay  time.Duration
	DeleteDelay time.Duration
	LoginCalls  int
	DeleteCalls int
	NextStatus  int
}

func NewMemoryMockSigner() *MemoryMockSigner {
	return &MemoryMockSigner{
		NextStatus: 3,
	}
}

func (m *MemoryMockSigner) Name() string            { return "memory-mock" }
func (m *MemoryMockSigner) UpstreamBaseURL() string { return "" }

func (m *MemoryMockSigner) ListAccounts(_ context.Context) ([]AccountRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := make([]AccountRecord, len(m.Accounts))
	copy(cp, m.Accounts)
	return cp, nil
}

func (m *MemoryMockSigner) StartLogin(ctx context.Context, _ LoginStartRequest) (*LoginTicket, error) {
	m.mu.Lock()
	m.LoginCalls++
	seq := m.LoginCalls
	delay := m.LoginDelay
	m.mu.Unlock()

	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return &LoginTicket{
		Code:      1,
		Msg:       "ok",
		CID:       fmt.Sprintf("native_cid_%d", seq),
		QR:        fmt.Sprintf("NATIVE_PREWARM_QR_%d", seq),
		QRExpired: 240,
		Status:    3,
	}, nil
}

func (m *MemoryMockSigner) PollLogin(_ context.Context, _ string, _ string) (*LoginPollResult, error) {
	m.mu.Lock()
	st := m.NextStatus
	m.mu.Unlock()
	return &LoginPollResult{
		Code:   1,
		Status: st,
		Msg:    "ok",
	}, nil
}

func (m *MemoryMockSigner) Logout(_ context.Context, wxid string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.Accounts {
		if m.Accounts[i].Wxid == wxid {
			m.Accounts[i].Status = 0
		}
	}
	return nil
}

func (m *MemoryMockSigner) DeleteAccount(ctx context.Context, wxid string) error {
	m.mu.Lock()
	m.DeleteCalls++
	delay := m.DeleteDelay
	m.mu.Unlock()

	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	filtered := m.Accounts[:0]
	for _, a := range m.Accounts {
		if a.Wxid != wxid {
			filtered = append(filtered, a)
		}
	}
	m.Accounts = filtered
	return nil
}
