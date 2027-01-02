package gateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"amicite-protocol/internal/bakchat"
	"amicite-protocol/internal/signer"
	"amicite-protocol/internal/xwechat"
)

type accountSnapshot struct {
	updatedAt time.Time
	accounts  []signer.AccountRecord
}

type warmQRTicket struct {
	deviceName string
	wxidHint   string
	ticket     *signer.LoginTicket
	fetchedAt  time.Time
	expiresAt  time.Time
}

type GatewayOptions struct {
	DefaultDeviceName string
	SyncInterval      time.Duration
	EnableAutoPrewarm bool
}

// Server implements the lock-free :20365 HTTP control plane backed by
// the native BakChat v3.5 engine, pure-Go SQLCipher 4 / SQLite 3 (+ WAL) archive reader, and X11 screencast.
type Server struct {
	signer  signer.AuthSigner
	bakchat *bakchat.Engine
	opts    GatewayOptions
	proxy   *httputil.ReverseProxy

	snapPtr          atomic.Pointer[accountSnapshot]
	activeLoginUntil atomic.Int64

	refreshMu      sync.Mutex
	refreshInflyCh chan struct{}
	refreshLastErr error

	tombMu     sync.RWMutex
	tombstones map[string]time.Time

	qrMu        sync.Mutex
	warmByKey   map[string]*warmQRTicket
	warmingKeys map[string]chan struct{}
	loginFlight map[string]chan struct{}

	delCh  chan string
	stopCh chan struct{}
	wg     sync.WaitGroup
}

func NewServer(sig signer.AuthSigner, engine *bakchat.Engine, opts GatewayOptions) *Server {
	if opts.SyncInterval <= 0 {
		opts.SyncInterval = 12 * time.Second
	}
	s := &Server{
		signer:      sig,
		bakchat:     engine,
		opts:        opts,
		tombstones:  make(map[string]time.Time),
		warmByKey:   make(map[string]*warmQRTicket),
		warmingKeys: make(map[string]chan struct{}),
		loginFlight: make(map[string]chan struct{}),
		delCh:       make(chan string, 64),
		stopCh:      make(chan struct{}),
	}
	s.snapPtr.Store(&accountSnapshot{
		updatedAt: time.Now(),
		accounts:  []signer.AccountRecord{},
	})
	if rawUpstream := sig.UpstreamBaseURL(); rawUpstream != "" {
		if parsed, err := url.Parse(rawUpstream); err == nil {
			s.proxy = httputil.NewSingleHostReverseProxy(parsed)
		}
	}
	s.wg.Add(2)
	go s.deleteWorker()
	go s.syncLoop()
	if opts.EnableAutoPrewarm {
		s.PrewarmQR("", opts.DefaultDeviceName)
	}
	return s
}

func (s *Server) Close() {
	select {
	case <-s.stopCh:
		return
	default:
		close(s.stopCh)
	}
	s.wg.Wait()
}

func (s *Server) defaultTransferMode() string {
	if bt, ok := s.signer.(signer.BackupTriggerProvider); ok {
		if m := strings.TrimSpace(bt.DefaultTransferMode()); m != "" {
			return m
		}
	}
	return "v3.5"
}

func (s *Server) RefreshAccountsNow(ctx context.Context) error {
	s.refreshMu.Lock()
	if ch := s.refreshInflyCh; ch != nil {
		s.refreshMu.Unlock()
		select {
		case <-ch:
			s.refreshMu.Lock()
			err := s.refreshLastErr
			s.refreshMu.Unlock()
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ch := make(chan struct{})
	s.refreshInflyCh = ch
	s.refreshMu.Unlock()

	err := s.doRefreshAccountsNow(ctx)

	s.refreshMu.Lock()
	s.refreshLastErr = err
	s.refreshInflyCh = nil
	close(ch)
	s.refreshMu.Unlock()
	return err
}

func (s *Server) doRefreshAccountsNow(ctx context.Context) error {
	list, err := s.signer.ListAccounts(ctx)
	if err != nil {
		return err
	}
	s.tombMu.RLock()
	filtered := make([]signer.AccountRecord, 0, len(list))
	now := time.Now()
	for _, item := range list {
		if exp, deleted := s.tombstones[item.Wxid]; deleted && now.Before(exp) {
			continue
		}
		if s.bakchat != nil {
			if prog, ok := s.bakchat.GetProgress(item.Wxid); ok && (prog.HaveChat || prog.BackupStatus > 0) {
				item.BackupStatus = prog.BackupStatus
				item.BackupMsg = prog.BackupMsg
				item.BackupProc = prog.BackupProc
				item.TransferMode = prog.TransferMode
				item.HaveChat = prog.HaveChat
				if prog.LastTime > 0 {
					item.LastTime = prog.LastTime
				}
				if prog.LastSize > 0 {
					item.LastSize = prog.LastSize
				}
			}
		}
		filtered = append(filtered, item)
	}
	s.tombMu.RUnlock()

	s.snapPtr.Store(&accountSnapshot{
		updatedAt: now,
		accounts:  filtered,
	})
	return nil
}

func (s *Server) syncLoop() {
	defer s.wg.Done()
	initCtx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	_ = s.RefreshAccountsNow(initCtx)
	cancel()

	ticker := time.NewTicker(s.opts.SyncInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			ctx, c := context.WithTimeout(context.Background(), 10*time.Second)
			_ = s.RefreshAccountsNow(ctx)
			c()
		}
	}
}

func (s *Server) deleteWorker() {
	defer s.wg.Done()
	for {
		select {
		case <-s.stopCh:
			return
		case wxid := <-s.delCh:
			if s.bakchat != nil {
				_ = s.bakchat.DeleteAccountData(wxid)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			_ = s.signer.DeleteAccount(ctx, wxid)
			cancel()

			rctx, rcancel := context.WithTimeout(context.Background(), 8*time.Second)
			_ = s.RefreshAccountsNow(rctx)
			rcancel()

			if s.opts.EnableAutoPrewarm && len(s.currentAccounts()) == 0 {
				s.PrewarmQR("", s.opts.DefaultDeviceName)
			}
		}
	}
}

func (s *Server) currentAccounts() []signer.AccountRecord {
	snap := s.snapPtr.Load()
	if snap == nil {
		return nil
	}
	out := make([]signer.AccountRecord, len(snap.accounts))
	copy(out, snap.accounts)
	for i := range out {
		if s.bakchat != nil {
			if prog, ok := s.bakchat.GetProgress(out[i].Wxid); ok && (prog.HaveChat || prog.BackupStatus > 0) {
				out[i].BackupStatus = prog.BackupStatus
				out[i].BackupMsg = prog.BackupMsg
				out[i].BackupProc = prog.BackupProc
				out[i].TransferMode = prog.TransferMode
				out[i].HaveChat = prog.HaveChat
				if prog.LastTime > 0 {
					out[i].LastTime = prog.LastTime
				}
				if prog.LastSize > 0 {
					out[i].LastSize = prog.LastSize
				}
			}
		}
	}
	return out
}

func qrCacheKey(wxidHint, deviceName string) string {
	h := strings.TrimSpace(wxidHint)
	if h == "" {
		return "untargeted|"
	}
	return h + "|" + strings.TrimSpace(deviceName)
}

func (s *Server) PrewarmQR(wxidHint, deviceName string) bool {
	if s.signer != nil && s.signer.Name() == "open-macwechat-native" {
		return false
	}
	key := qrCacheKey(wxidHint, deviceName)
	now := time.Now()
	s.qrMu.Lock()
	if existing, ok := s.warmByKey[key]; ok && existing.expiresAt.Sub(now) > 30*time.Second {
		s.qrMu.Unlock()
		return false
	}
	if _, inflight := s.warmingKeys[key]; inflight {
		s.qrMu.Unlock()
		return false
	}
	done := make(chan struct{})
	s.warmingKeys[key] = done
	s.qrMu.Unlock()

	go func() {
		defer func() {
			s.qrMu.Lock()
			delete(s.warmingKeys, key)
			s.qrMu.Unlock()
			close(done)
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		ticket, err := s.signer.StartLogin(ctx, signer.LoginStartRequest{
			WxidHint:   wxidHint,
			DeviceName: deviceName,
		})
		if err == nil && ticket != nil && ticket.Code == 1 && ticket.QR != "" {
			ticket.QR = xwechat.EnhanceQRDataURI(ticket.QR)
			expSec := ticket.QRExpired
			if expSec <= 0 {
				expSec = 240
			}
			s.qrMu.Lock()
			s.warmByKey[key] = &warmQRTicket{
				deviceName: deviceName,
				wxidHint:   wxidHint,
				ticket:     ticket,
				fetchedAt:  time.Now(),
				expiresAt:  time.Now().Add(time.Duration(expSec) * time.Second),
			}
			s.qrMu.Unlock()
		}
	}()
	return true
}

func (s *Server) consumeWarmQR(wxidHint, deviceName string) *signer.LoginTicket {
	key := qrCacheKey(wxidHint, deviceName)
	s.qrMu.Lock()
	waitCh := s.warmingKeys[key]
	s.qrMu.Unlock()

	if waitCh != nil {
		select {
		case <-waitCh:
		case <-time.After(36 * time.Second):
		}
	}

	now := time.Now()
	s.qrMu.Lock()
	defer s.qrMu.Unlock()
	if entry, ok := s.warmByKey[key]; ok {
		delete(s.warmByKey, key)
		if entry.expiresAt.Sub(now) > 20*time.Second {
			rem := int(entry.expiresAt.Sub(now).Seconds())
			cp := *entry.ticket
			cp.QRExpired = rem
			return &cp
		}
	}
	return nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", s.handleHealthz)
	mux.HandleFunc("/api/wx/list", s.handleList)
	mux.HandleFunc("/api/wx/login", s.handleLogin)
	mux.HandleFunc("/api/wx/status", s.handleStatus)
	mux.HandleFunc("/api/wx/logout", s.handleLogout)
	mux.HandleFunc("/api/wx/del", s.handleDelete)
	mux.HandleFunc("/api/wx/swipvalid_err", s.handleSwipValidErr)
	mux.HandleFunc("/api/capture/status", s.handleCaptureStatus)
	mux.HandleFunc("/api/capture/stop", s.handleCaptureStop)
	mux.HandleFunc("/viewer/ws", s.handleViewerWS)
	mux.HandleFunc("/api/wx/captcha/ws", s.handleViewerWS)
	mux.HandleFunc("/api/wx/backup", s.handleBackup)
	mux.HandleFunc("/api/wx/backup_version", s.handleBackupVersion)
	mux.HandleFunc("/api/wx/backup_status", s.handleBackupStatus)
	mux.HandleFunc("/api/wx/backup_start", s.handleBackupStart)
	mux.HandleFunc("/api/wx/backup_break", s.handleBackupBreak)
	mux.HandleFunc("/api/wx/restore_break", s.handleRestoreBreak)
	mux.HandleFunc("/api/wx/db_key", s.handleDBKey)
	mux.HandleFunc("/api/app/restart", s.handleAppRestart)
	mux.HandleFunc("/api/msg/sess_list", s.handleSessList)
	mux.HandleFunc("/api/msg/sess_chat", s.handleSessChat)
	mux.HandleFunc("/api/msg/convert_voice", s.handleConvertVoice)
	mux.HandleFunc("/WeChatFiles/", s.handleWeChatFiles)
	mux.HandleFunc("/svc/", s.handleLocalSvc)
	mux.HandleFunc("/", s.handleFallbackProxy)
	return mux
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":      "ok",
		"engine":      "amicite-protocol-go",
		"signer":      s.signer.Name(),
		"bakchat_tcp": s.bakchatAddr(),
	})
}

func (s *Server) bakchatAddr() string {
	if s.bakchat == nil {
		return ""
	}
	return s.bakchat.TCPAddr()
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	forceFresh := q.Get("fresh") == "1" || q.Get("refresh") == "1"
	inActiveLogin := time.Now().UnixMilli() < s.activeLoginUntil.Load()
	snap := s.snapPtr.Load()
	maxAge := s.opts.SyncInterval
	if inActiveLogin {
		maxAge = 700 * time.Millisecond
	}
	if forceFresh || snap == nil || (inActiveLogin && time.Since(snap.updatedAt) >= maxAge) {
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		_ = s.RefreshAccountsNow(ctx)
		cancel()
	}
	users := s.currentAccounts()
	if users == nil {
		users = []signer.AccountRecord{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"code":  1,
		"msg":   "ok",
		"users": users,
		"svc":   true,
	})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	wxidHint := strings.TrimSpace(q.Get("w"))
	deviceName := strings.TrimSpace(q.Get("device_name"))
	if deviceName == "" {
		deviceName = strings.TrimSpace(r.Header.Get("X-Trim-Username"))
	}
	if deviceName == "" {
		deviceName = s.opts.DefaultDeviceName
	}
	if q.Get("prewarm") == "1" {
		started := s.PrewarmQR(wxidHint, deviceName)
		writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok", "prewarming": started})
		return
	}

	s.activeLoginUntil.Store(time.Now().Add(45 * time.Second).UnixMilli())

	if cached := s.consumeWarmQR(wxidHint, deviceName); cached != nil {
		writeJSON(w, http.StatusOK, cached)
		return
	}

	ticket, err := s.signer.StartLogin(r.Context(), signer.LoginStartRequest{
		WxidHint:   wxidHint,
		DeviceName: deviceName,
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{
			"code": 0,
			"msg":  err.Error(),
		})
		return
	}
	if ticket != nil && ticket.QR != "" {
		ticket.QR = xwechat.EnhanceQRDataURI(ticket.QR)
	}
	writeJSON(w, http.StatusOK, ticket)
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	s.activeLoginUntil.Store(time.Now().Add(30 * time.Second).UnixMilli())
	q := r.URL.Query()
	cid := strings.TrimSpace(q.Get("cid"))
	wxidHint := strings.TrimSpace(q.Get("w"))
	polled, err := s.signer.PollLogin(r.Context(), cid, wxidHint)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"code": 0, "msg": err.Error()})
		return
	}
	if polled.QR != "" {
		polled.QR = xwechat.EnhanceQRDataURI(polled.QR)
	}
	switch polled.Status {
	case 1, 13, 14, 17:
		if polled.Wxid != "" {
			s.tombMu.Lock()
			delete(s.tombstones, polled.Wxid)
			s.tombMu.Unlock()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		_ = s.RefreshAccountsNow(ctx)
		cancel()
	case 11, 12:
		// WxBackup keeps /api/wx/status at 12 (confirming) while adding the online user to /api/wx/list!
		// Trigger a background singleflight snapshot refresh immediately so DirectProtocolDriver claims in < 1.5s.
		snap := s.snapPtr.Load()
		if snap == nil || time.Since(snap.updatedAt) >= 700*time.Millisecond {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				defer cancel()
				_ = s.RefreshAccountsNow(ctx)
			}()
		}
	}
	writeJSON(w, http.StatusOK, polled)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	wxid := strings.TrimSpace(r.URL.Query().Get("w"))
	if wxid == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": 0, "msg": "missing w"})
		return
	}
	s.activeLoginUntil.Store(0)
	s.qrMu.Lock()
	s.warmByKey = make(map[string]*warmQRTicket)
	s.qrMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	if err := s.signer.Logout(ctx, wxid); err != nil {
		log.Printf("[amicite-protocol] logout failed wxid=%s err=%v", wxid, err)
		writeJSON(w, http.StatusOK, map[string]any{"code": 0, "msg": err.Error()})
		return
	}

	stillOnline := false
	for attempt := 0; attempt < 3; attempt++ {
		rctx, rcancel := context.WithTimeout(context.Background(), 6*time.Second)
		rerr := s.RefreshAccountsNow(rctx)
		rcancel()
		if rerr != nil {
			log.Printf("[amicite-protocol] logout verify refresh warning wxid=%s err=%v", wxid, rerr)
			stillOnline = false
			break
		}
		stillOnline = false
		for _, acc := range s.currentAccounts() {
			if acc.Wxid == wxid && acc.Status == 1 {
				stillOnline = true
				break
			}
		}
		if !stillOnline {
			break
		}
		if attempt < 2 {
			time.Sleep(400 * time.Millisecond)
		}
	}

	if stillOnline {
		log.Printf("[amicite-protocol] logout warning: upstream still reports wxid=%s status=1 after /api/wx/logout", wxid)
		writeJSON(w, http.StatusOK, map[string]any{
			"code": 0,
			"msg":  "协议端仍显示该账号在线，移动端可能未下线，请查看容器日志或在手机微信手动退出该设备",
		})
		return
	}

	snap := s.snapPtr.Load()
	if snap != nil {
		next := make([]signer.AccountRecord, len(snap.accounts))
		copy(next, snap.accounts)
		for i := range next {
			if next[i].Wxid == wxid {
				next[i].Status = 0
			}
		}
		s.snapPtr.Store(&accountSnapshot{updatedAt: time.Now(), accounts: next})
	}
	log.Printf("[amicite-protocol] logout ok wxid=%s", wxid)
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	wxid := strings.TrimSpace(r.URL.Query().Get("w"))
	if wxid == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": 0, "msg": "missing w"})
		return
	}
	s.tombMu.Lock()
	s.tombstones[wxid] = time.Now().Add(2 * time.Minute)
	s.tombMu.Unlock()

	if snap := s.snapPtr.Load(); snap != nil {
		next := make([]signer.AccountRecord, 0, len(snap.accounts))
		for _, item := range snap.accounts {
			if item.Wxid != wxid {
				next = append(next, item)
			}
		}
		s.snapPtr.Store(&accountSnapshot{updatedAt: time.Now(), accounts: next})
	}

	select {
	case s.delCh <- wxid:
	default:
		go func() {
			if s.bakchat != nil {
				_ = s.bakchat.DeleteAccountData(wxid)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			_ = s.signer.DeleteAccount(ctx, wxid)
		}()
	}

	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func (s *Server) handleCaptureStatus(w http.ResponseWriter, r *http.Request) {
	if caster, ok := s.signer.(signer.ScreencastProvider); ok {
		writeJSON(w, http.StatusOK, map[string]any{
			"code":     1,
			"running":  caster.ScreencastRunning(),
			"viewerWS": "/viewer/ws",
		})
		return
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"code":     1,
		"running":  false,
		"viewerWS": "/viewer/ws",
	})
}

func (s *Server) handleCaptureStop(w http.ResponseWriter, r *http.Request) {
	if caster, ok := s.signer.(signer.ScreencastProvider); ok {
		caster.StopScreencast()
		writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
		return
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func (s *Server) handleSwipValidErr(w http.ResponseWriter, r *http.Request) {
	if caster, ok := s.signer.(signer.ScreencastProvider); ok {
		caster.StopScreencast()
		writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
		return
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

// handleBackup triggers an active PC-side incremental DB + WAL sync scan for xwechat 4.x slots.
func (s *Server) handleBackup(w http.ResponseWriter, r *http.Request) {
	wxid := strings.TrimSpace(r.URL.Query().Get("w"))
	if wxid == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": 0, "msg": "missing w"})
		return
	}
	if bt, ok := s.signer.(signer.BackupTriggerProvider); ok {
		res, err := bt.TriggerIncrementalSync(r.Context(), wxid)
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"code": 1103,
				"msg":  err.Error(),
			})
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = s.RefreshAccountsNow(ctx)
		cancel()
		writeJSON(w, http.StatusOK, map[string]any{
			"code":          1,
			"msg":           "ok",
			"transfer_mode": res.TransferMode,
			"sessions":      res.Sessions,
			"total":         res.Messages,
			"last_time":     res.LastTime,
			"last_size":     res.LastSize,
			"have_chat":     res.HaveChat,
			"key_required":  res.KeyRequired,
			"backup_msg":    res.BackupMsg,
		})
		return
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func (s *Server) handleDBKey(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"code": 0, "msg": "Method Not Allowed"})
		return
	}
	bt, ok := s.signer.(signer.BackupTriggerProvider)
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": 0, "msg": "current signer does not support local SQLCipher key binding"})
		return
	}
	var body struct {
		Wxid       string `json:"wxid"`
		W          string `json:"w"`
		Passphrase string `json:"passphrase"`
		RawKey     string `json:"raw_key"`
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 16*1024))
	if err != nil || json.Unmarshal(raw, &body) != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": 0, "msg": "invalid JSON body"})
		return
	}
	wxid := strings.TrimSpace(body.Wxid)
	if wxid == "" {
		wxid = strings.TrimSpace(body.W)
	}
	verified, err := bt.ConfigureAccountKey(wxid, body.Passphrase, body.RawKey)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"code": 0, "msg": err.Error()})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	_ = s.RefreshAccountsNow(ctx)
	cancel()
	writeJSON(w, http.StatusOK, map[string]any{
		"code":         1,
		"msg":          "ok",
		"verified_dbs": verified,
	})
}

type coreRestarter interface {
	RestartCore(ctx context.Context) error
}

func (s *Server) handleAppRestart(w http.ResponseWriter, r *http.Request) {
	s.qrMu.Lock()
	s.warmByKey = make(map[string]*warmQRTicket)
	s.qrMu.Unlock()

	if rs, ok := s.signer.(coreRestarter); ok {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if err := rs.RestartCore(ctx); err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"code": 0, "msg": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
		return
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func (s *Server) handleBackupVersion(w http.ResponseWriter, r *http.Request) {
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"code":          1,
		"transfer_mode": s.defaultTransferMode(),
		"isv4":          true,
	})
}

func (s *Server) handleBackupStatus(w http.ResponseWriter, r *http.Request) {
	wxid := strings.TrimSpace(r.URL.Query().Get("w"))
	mode := s.defaultTransferMode()
	if s.bakchat != nil {
		if prog, ok := s.bakchat.GetProgress(wxid); ok && (prog.HaveChat || prog.BackupStatus > 0) {
			writeJSON(w, http.StatusOK, map[string]any{
				"code":           1,
				"msg":            "ok",
				"backup_status":  prog.BackupStatus,
				"backup_msg":     prog.BackupMsg,
				"backup_proc":    prog.BackupProc,
				"proc1":          prog.Proc1,
				"proc2":          prog.Proc2,
				"proc3":          prog.Proc3,
				"speed":          prog.SpeedBps,
				"remaining_time": prog.RemainingTimeMs,
				"index":          prog.TransferredCount,
				"total":          prog.TotalCount,
				"transfer_mode":  prog.TransferMode,
				"have_chat":      prog.HaveChat,
			})
			return
		}
	}
	if ar, ok := s.signer.(signer.ArchiveReader); ok && wxid != "" {
		sessions := ar.ListArchiveSessions(wxid)
		if len(sessions) > 0 {
			var totalMsgs int64
			var maxTime int64
			for _, sess := range sessions {
				totalMsgs += int64(sess.Total)
				if sess.EndTime > maxTime {
					maxTime = sess.EndTime
				}
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"code":          1,
				"msg":           "ok",
				"backup_status": 0,
				"backup_msg":    "实时自动归档已同步",
				"backup_proc":   1.0,
				"index":         totalMsgs,
				"total":         totalMsgs,
				"last_time":     maxTime,
				"transfer_mode": mode,
				"have_chat":     true,
			})
			return
		}
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"code":          1,
		"backup_status": 0,
		"backup_msg":    "未备份",
		"transfer_mode": mode,
		"have_chat":     false,
	})
}

func (s *Server) handleBackupStart(w http.ResponseWriter, r *http.Request) {
	wxid := strings.TrimSpace(r.URL.Query().Get("w"))
	if wxid == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": 0, "msg": "missing w"})
		return
	}
	if s.bakchat != nil && s.proxy == nil {
		var key [16]byte
		var hello [16]byte
		var ack [16]byte
		_, _ = rand.Read(key[:])
		_, _ = rand.Read(hello[:])
		_, _ = rand.Read(ack[:])
		ticketID := "bak_" + hex.EncodeToString(hello[:6])
		s.bakchat.RegisterTicket(bakchat.BackupSessionTicket{
			ID:          ticketID,
			Wxid:        wxid,
			SessionKey:  key[:],
			ClientHello: hello[:],
			ServerAck:   ack[:],
			ExpiresAt:   time.Now().Add(15 * time.Minute),
		})
		writeJSON(w, http.StatusOK, map[string]any{
			"code":        1,
			"msg":         "ok",
			"ticket_id":   ticketID,
			"session_key": hex.EncodeToString(key[:]),
			"hello_token": hex.EncodeToString(hello[:]),
			"tcp_addr":    s.bakchat.TCPAddr(),
		})
		return
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func (s *Server) handleBackupBreak(w http.ResponseWriter, r *http.Request) {
	wxid := strings.TrimSpace(r.URL.Query().Get("w"))
	if s.bakchat != nil && wxid != "" {
		s.bakchat.AbortTransfer(wxid)
	}
	if s.proxy != nil {
		go func(rawQuery string) {
			req, err := http.NewRequest(http.MethodGet, s.signer.UpstreamBaseURL()+"/api/wx/backup_break?"+rawQuery, nil)
			if err == nil {
				client := &http.Client{Timeout: 4 * time.Second}
				resp, err := client.Do(req)
				if err == nil {
					_ = resp.Body.Close()
				}
			}
		}(r.URL.RawQuery)
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func (s *Server) handleRestoreBreak(w http.ResponseWriter, r *http.Request) {
	if s.proxy != nil {
		go func(rawQuery string) {
			req, err := http.NewRequest(http.MethodGet, s.signer.UpstreamBaseURL()+"/api/wx/restore_break?"+rawQuery, nil)
			if err == nil {
				client := &http.Client{Timeout: 4 * time.Second}
				resp, err := client.Do(req)
				if err == nil {
					_ = resp.Body.Close()
				}
			}
		}(r.URL.RawQuery)
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok"})
}

func paginateSlice[T any](items []T, page, size int) []T {
	if len(items) == 0 {
		return []T{}
	}
	if page <= 0 || size <= 0 {
		return items
	}
	start := (page - 1) * size
	if start >= len(items) {
		return []T{}
	}
	end := start + size
	if end > len(items) {
		end = len(items)
	}
	return items[start:end]
}

func (s *Server) handleSessList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	wxid := strings.TrimSpace(q.Get("w"))
	page, _ := strconv.Atoi(q.Get("page"))
	size, _ := strconv.Atoi(q.Get("size"))

	if s.bakchat != nil {
		sessions := s.bakchat.ListSessions(wxid)
		if len(sessions) > 0 {
			total := len(sessions)
			paged := paginateSlice(sessions, page, size)
			writeJSON(w, http.StatusOK, map[string]any{
				"code":  1,
				"msg":   "ok",
				"total": total,
				"sess":  paged,
			})
			return
		}
	}

	if ar, ok := s.signer.(signer.ArchiveReader); ok && wxid != "" {
		sessions := ar.ListArchiveSessions(wxid)
		if len(sessions) > 0 || s.proxy == nil {
			total := len(sessions)
			paged := paginateSlice(sessions, page, size)
			writeJSON(w, http.StatusOK, map[string]any{
				"code":  1,
				"msg":   "ok",
				"total": total,
				"sess":  paged,
			})
			return
		}
	}

	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok", "total": 0, "sess": []any{}})
}

func (s *Server) handleSessChat(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	wxid := strings.TrimSpace(q.Get("w"))
	sess := strings.TrimSpace(q.Get("sess"))
	if sess == "" {
		sess = strings.TrimSpace(q.Get("session"))
	}
	page, _ := strconv.Atoi(q.Get("page"))
	size, _ := strconv.Atoi(q.Get("size"))
	if page < 1 {
		page = 1
	}
	if size < 1 {
		size = 200
	}

	if s.bakchat != nil {
		chats, total := s.bakchat.QueryMessages(wxid, sess, page, size)
		if total > 0 {
			if chats == nil {
				chats = []bakchat.StoredChatMessage{}
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"code":  1,
				"msg":   "ok",
				"total": total,
				"chats": chats,
			})
			return
		}
	}

	if ar, ok := s.signer.(signer.ArchiveReader); ok && wxid != "" && sess != "" {
		chats, total := ar.QueryArchiveMessages(wxid, sess, page, size)
		if total > 0 || s.proxy == nil {
			if chats == nil {
				chats = []signer.ArchiveMessage{}
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"code":  1,
				"msg":   "ok",
				"total": total,
				"chats": chats,
			})
			return
		}
	}

	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": 1, "msg": "ok", "total": 0, "chats": []any{}})
}

func (s *Server) handleLocalSvc(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, 512*1024))
	if err != nil {
		http.Error(w, "Payload Too Large", http.StatusRequestEntityTooLarge)
		return
	}
	var reqMap map[string]any
	_ = json.Unmarshal(bodyBytes, &reqMap)
	if reqMap == nil {
		reqMap = map[string]any{}
	}
	apiPath := strings.TrimPrefix(r.URL.Path, "/svc/")
	payload := signer.BuildLocalSvcPayload(apiPath, reqMap)
	signed, err := signer.SignSvcResponse(payload)
	if err != nil {
		http.Error(w, "Sign Error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(signed)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(signed)
}

func (s *Server) handleFallbackProxy(w http.ResponseWriter, r *http.Request) {
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"code": 404, "msg": "not found"})
}

func (s *Server) handleWeChatFiles(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/WeChatFiles/")
	slash := strings.IndexByte(trimmed, '/')
	if slash > 0 {
		wxid := trimmed[:slash]
		rel := trimmed[slash+1:]
		if strings.HasPrefix(rel, "xwechat/") {
			if mp, ok := s.signer.(signer.MediaProvider); ok {
				data, ct, err := mp.ResolveMedia(wxid, rel)
				if err != nil {
					http.NotFound(w, r)
					return
				}
				if ct != "" {
					w.Header().Set("Content-Type", ct)
				}
				w.Header().Set("Cache-Control", "public, max-age=86400")
				http.ServeContent(w, r, filepath.Base(rel), time.Time{}, bytes.NewReader(data))
				return
			}
		}
	}
	s.handleFallbackProxy(w, r)
}

func (s *Server) handleConvertVoice(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	wxid := strings.TrimSpace(q.Get("w"))
	msgID := strings.TrimSpace(q.Get("id"))
	if mp, ok := s.signer.(signer.MediaProvider); ok && wxid != "" && msgID != "" {
		data, ct, err := mp.ResolveVoice(wxid, msgID)
		if err == nil && len(data) > 0 {
			if ct == "" {
				ct = "audio/silk"
			}
			w.Header().Set("Content-Type", ct)
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
			return
		}
	}
	if s.proxy != nil {
		s.proxy.ServeHTTP(w, r)
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"code": 0, "msg": "voice not found"})
}
