package xwechat

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"amicite-protocol/internal/signer"
	"amicite-protocol/internal/sqlcipher4"
	"amicite-protocol/internal/sqlite3read"
)

const (
	xwdHeaderVersion = 7
	zPixmapFormat    = 2
	baseDisplayNum   = 100
)

var (
	ErrInvalidXWD       = errors.New("xwechat: invalid X11 XWD framebuffer dump")
	ErrWeChatBinMissing = errors.New("xwechat: official Linux WeChat 4.x binary (/usr/bin/wechat) not found")
)

type HostConfig struct {
	DataDir    string
	WeChatBin  string
	XvfbBin    string
	XwdBin     string
	XdotoolBin string
	RunAsUser  string
	QRRegion   *image.Rectangle
}

type accountSlot struct {
	SlotID        string
	DisplayNum    int
	HomeDir       string
	TargetWxid    string
	BoundWxid     string
	Nickname      string
	Alias         string
	Head          string
	CreatedAt     time.Time
	ScannedSeen   bool
	Online        bool
	PassphraseHex string
	RawKeyHex     string
	DBKeys        map[string]string
	LastSyncTime  int64
	LastSyncSize  int64
	LastSyncMsgs  int64
	KeyRequired   bool

	xvfbCmd     *exec.Cmd
	wechatCmd   *exec.Cmd
	captureCmd  *exec.Cmd
	lastKeyScan time.Time
}

type cachedSQLiteEntry struct {
	mtimeNano    int64
	size         int64
	walMtimeNano int64
	walSize      int64
	db           *sqlite3read.DB
}

// Host implements signer.AuthSigner, signer.ArchiveReader, signer.BackupTriggerProvider, and signer.ScreencastProvider
// using 100% genuine official Linux WeChat 4.x processes isolated in per-account Xvfb sandboxes —
// zero third-party cloud svc, zero multi-account paywall, native x86_64 + arm64 support.
type Host struct {
	cfg HostConfig

	mu          sync.Mutex
	nextSlotSeq int
	slotsByCID  map[string]*accountSlot
	slotsByWxid map[string]*accountSlot
	usedDisplay map[int]bool

	cacheMu sync.Mutex
	dbCache map[string]cachedSQLiteEntry
}

func resolveDefaultWeChatBin(configured string) string {
	for _, cand := range []string{configured, "/usr/bin/wechat", "/opt/wechat/wechat"} {
		if cand == "" {
			continue
		}
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	if configured != "" {
		return configured
	}
	return "/usr/bin/wechat"
}

func NewHost(cfg HostConfig) *Host {
	if cfg.DataDir == "" {
		cfg.DataDir = "./data/xwechat"
	}
	cfg.WeChatBin = resolveDefaultWeChatBin(cfg.WeChatBin)
	if cfg.XvfbBin == "" {
		cfg.XvfbBin = "Xvfb"
	}
	if cfg.XwdBin == "" {
		cfg.XwdBin = "xwd"
	}
	if cfg.XdotoolBin == "" {
		cfg.XdotoolBin = "xdotool"
	}
	if cfg.RunAsUser == "" {
		cfg.RunAsUser = "node"
	}
	_ = os.MkdirAll(filepath.Join(cfg.DataDir, "slots"), 0o755)
	_ = os.MkdirAll(filepath.Join(cfg.DataDir, "keys"), 0o700)
	_ = os.MkdirAll(filepath.Join(cfg.DataDir, "decrypted"), 0o700)
	h := &Host{
		cfg:         cfg,
		slotsByCID:  make(map[string]*accountSlot),
		slotsByWxid: make(map[string]*accountSlot),
		usedDisplay: make(map[int]bool),
		dbCache:     make(map[string]cachedSQLiteEntry),
	}
	h.discoverPersistedSlots()
	return h
}

func (h *Host) Name() string                { return "open-xwechat4-headless" }
func (h *Host) UpstreamBaseURL() string     { return "" }
func (h *Host) DefaultTransferMode() string { return "xwechat-4.0" }

func (h *Host) Close() {
	h.mu.Lock()
	slots := make([]*accountSlot, 0, len(h.slotsByCID)+len(h.slotsByWxid))
	seen := make(map[*accountSlot]bool)
	for _, s := range h.slotsByCID {
		if !seen[s] {
			seen[s] = true
			slots = append(slots, s)
		}
	}
	for _, s := range h.slotsByWxid {
		if !seen[s] {
			seen[s] = true
			slots = append(slots, s)
		}
	}
	h.mu.Unlock()

	for _, s := range slots {
		h.stopSlotProcesses(s)
	}
}

func (h *Host) discoverPersistedSlots() {
	slotsRoot := filepath.Join(h.cfg.DataDir, "slots")
	entries, err := os.ReadDir(slotsRoot)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		homeDir := filepath.Join(slotsRoot, ent.Name())
		wxid, ok := detectLoggedInWxid(homeDir)
		if !ok {
			continue
		}
		passHex, rawKey, dbKeys := h.loadCachedKeys(wxid)
		slot := &accountSlot{
			SlotID:        ent.Name(),
			HomeDir:       homeDir,
			BoundWxid:     wxid,
			Nickname:      wxid,
			CreatedAt:     time.Now(),
			Online:        false,
			PassphraseHex: passHex,
			RawKeyHex:     rawKey,
			DBKeys:        dbKeys,
		}
		if prev, exists := h.slotsByWxid[wxid]; exists && prev != nil {
			_, prevDir := findAccountStorageDir(prev.HomeDir, wxid)
			_, curDir := findAccountStorageDir(homeDir, wxid)
			if prevDir != "" && curDir != "" && LatestStorageModTime(prevDir).After(LatestStorageModTime(curDir)) {
				continue
			}
		}
		h.slotsByWxid[wxid] = slot
		h.enrichSlotProfileFromContacts(slot, wxid)
	}
}

// ExtractCanonicalWxidFromDirName strips official WeChat 4.x's 4-char random directory suffix
// (e.g. "wxid_abc123def456_8a9f" -> "wxid_abc123def456").
func ExtractCanonicalWxidFromDirName(dirName string) (string, bool) {
	name := strings.TrimSpace(dirName)
	if name == "" || name == "all_users" || name == "Backup" || name == "WMPF" || strings.HasPrefix(name, ".") {
		return "", false
	}
	lastUnderscore := strings.LastIndexByte(name, '_')
	if lastUnderscore > 4 && len(name)-lastUnderscore-1 == 4 {
		suffix := name[lastUnderscore+1:]
		isAlnum := true
		for i := 0; i < len(suffix); i++ {
			c := suffix[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
				isAlnum = false
				break
			}
		}
		if isAlnum {
			return name[:lastUnderscore], true
		}
	}
	return name, true
}

func findAccountStorageDir(homeDir string, targetWxid string) (string, string) {
	found := DiscoverAccountStorages(homeDir, targetWxid)
	if len(found) == 0 {
		return "", ""
	}
	return found[0].Wxid, found[0].StorageDir
}

func detectLoggedInWxid(homeDir string) (string, bool) {
	wxid, dir := findAccountStorageDir(homeDir, "")
	return wxid, dir != ""
}

func findContactDBPath(homeDir string) string {
	_, dir := findAccountStorageDir(homeDir, "")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "contact", "contact.db")
}

func hasScannedAvatarHint(homeDir string, since time.Time) bool {
	return HasRecentLoginAssetActivity(homeDir, since)
}

func (h *Host) allocDisplayLocked() int {
	for d := baseDisplayNum; d < baseDisplayNum+256; d++ {
		if !h.usedDisplay[d] {
			h.usedDisplay[d] = true
			return d
		}
	}
	return baseDisplayNum
}

func (h *Host) ListAccounts(_ context.Context) ([]signer.AccountRecord, error) {
	h.mu.Lock()
	snapshotSlots := make([]*accountSlot, 0, len(h.slotsByWxid))
	for _, s := range h.slotsByWxid {
		snapshotSlots = append(snapshotSlots, s)
	}
	h.mu.Unlock()

	for _, slot := range snapshotSlots {
		if slot.BoundWxid != "" && (slot.Nickname == "" || slot.Nickname == slot.BoundWxid) {
			h.enrichSlotProfileFromContacts(slot, slot.BoundWxid)
		}
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	out := make([]signer.AccountRecord, 0, len(h.slotsByWxid))
	for wxid, slot := range h.slotsByWxid {
		status := 0
		if slot.Online && slot.wechatCmd != nil && slot.wechatCmd.ProcessState == nil {
			status = 1
		}
		hasKey := slot.PassphraseHex != "" || slot.RawKeyHex != "" || len(slot.DBKeys) > 0
		haveChat := hasKey || slot.LastSyncMsgs > 0 || findContactDBPath(slot.HomeDir) != ""
		nickname := slot.Nickname
		if nickname == "" {
			nickname = wxid
		}
		backupMsg := "实时自动归档已就绪"
		if slot.KeyRequired && !hasKey {
			backupMsg = "本地数据库已落盘（待配置密钥或通过迁移包导入）"
		}
		out = append(out, signer.AccountRecord{
			Wxid:         wxid,
			Nickname:     nickname,
			Alias:        slot.Alias,
			Head:         slot.Head,
			Status:       status,
			BackupStatus: 0,
			BackupMsg:    backupMsg,
			TransferMode: "xwechat-4.0",
			HaveChat:     haveChat,
			LastTime:     slot.LastSyncTime,
			LastSize:     slot.LastSyncSize,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Wxid < out[j].Wxid })
	return out, nil
}

func (h *Host) StartLogin(ctx context.Context, req signer.LoginStartRequest) (*signer.LoginTicket, error) {
	binPath := resolveDefaultWeChatBin(h.cfg.WeChatBin)
	if _, err := os.Stat(binPath); err != nil {
		return nil, fmt.Errorf("%w (%s)", ErrWeChatBinMissing, binPath)
	}
	h.cfg.WeChatBin = binPath

	h.mu.Lock()
	h.nextSlotSeq++
	cid := fmt.Sprintf("xwx_%d_%d", time.Now().Unix(), h.nextSlotSeq)
	var slot *accountSlot
	needRestart := false
	if req.WxidHint != "" {
		if existing, ok := h.slotsByWxid[req.WxidHint]; ok {
			slot = existing
			if !slot.Online {
				needRestart = true
			}
		}
	} else {
		for oldCID, existing := range h.slotsByCID {
			if existing.BoundWxid == "" && existing.TargetWxid == "" && time.Since(existing.CreatedAt) > 25*time.Second {
				slot = existing
				needRestart = true
				delete(h.slotsByCID, oldCID)
				break
			}
		}
	}
	if slot == nil {
		slotID := "slot_" + strconv.Itoa(h.nextSlotSeq)
		homeDir := filepath.Join(h.cfg.DataDir, "slots", slotID)
		_ = os.MkdirAll(filepath.Join(homeDir, "Documents"), 0o755)
		slot = &accountSlot{
			SlotID:     slotID,
			HomeDir:    homeDir,
			TargetWxid: req.WxidHint,
			CreatedAt:  time.Now(),
			DBKeys:     make(map[string]string),
		}
	}
	if slot.DisplayNum == 0 {
		slot.DisplayNum = h.allocDisplayLocked()
	}
	slot.CreatedAt = time.Now()
	slot.ScannedSeen = false
	h.slotsByCID[cid] = slot
	h.mu.Unlock()

	if needRestart {
		h.stopSlotProcesses(slot)
	}

	if err := h.ensureSlotProcesses(slot); err != nil {
		return nil, err
	}

	qrDataURI, err := h.waitAndCaptureQR(ctx, slot)
	if err != nil {
		h.mu.Lock()
		delete(h.slotsByCID, cid)
		isEphemeral := slot.BoundWxid == "" && slot.TargetWxid == ""
		if slot.BoundWxid == "" && slot.DisplayNum > 0 {
			delete(h.usedDisplay, slot.DisplayNum)
		}
		h.mu.Unlock()
		h.stopSlotProcesses(slot)
		if isEphemeral && slot.HomeDir != "" {
			_ = os.RemoveAll(slot.HomeDir)
		}
		return nil, err
	}
	return &signer.LoginTicket{
		Code:      1,
		Msg:       "ok",
		CID:       cid,
		QR:        qrDataURI,
		QRExpired: 240,
		Status:    3,
	}, nil
}

func (h *Host) PollLogin(_ context.Context, cid string, wxidHint string) (*signer.LoginPollResult, error) {
	h.mu.Lock()
	slot := h.slotsByCID[cid]
	if slot == nil && wxidHint != "" {
		slot = h.slotsByWxid[wxidHint]
	}
	h.mu.Unlock()

	if slot == nil {
		return &signer.LoginPollResult{Code: 1, Status: 13, Msg: "登录会话已过期"}, nil
	}

	if wxid, ok := detectLoggedInWxid(slot.HomeDir); ok {
		h.tryExtractAndCacheSQLCipherKeys(slot, wxid)
		h.enrichSlotProfileFromContacts(slot, wxid)
		h.mu.Lock()
		slot.BoundWxid = wxid
		if slot.Nickname == "" {
			slot.Nickname = wxid
		}
		slot.Online = true
		h.slotsByWxid[wxid] = slot
		delete(h.slotsByCID, cid)
		nick, alias, head := slot.Nickname, slot.Alias, slot.Head
		h.mu.Unlock()

		return &signer.LoginPollResult{
			Code:     1,
			Status:   1,
			Msg:      "ok",
			Wxid:     wxid,
			Nickname: nick,
			Alias:    alias,
			Head:     head,
		}, nil
	}

	if slot.ScannedSeen || hasScannedAvatarHint(slot.HomeDir, slot.CreatedAt) {
		slot.ScannedSeen = true
		return &signer.LoginPollResult{
			Code:   1,
			Status: 11,
			Msg:    "已扫码，请在手机微信确认登录",
		}, nil
	}

	return &signer.LoginPollResult{
		Code:   1,
		Status: 3,
		Msg:    "ok",
	}, nil
}

func (h *Host) Logout(_ context.Context, wxid string) error {
	h.mu.Lock()
	slot := h.slotsByWxid[wxid]
	if slot != nil {
		slot.Online = false
	}
	h.mu.Unlock()
	if slot != nil {
		h.stopSlotProcesses(slot)
	}
	return nil
}

func (h *Host) DeleteAccount(_ context.Context, wxid string) error {
	h.mu.Lock()
	slot := h.slotsByWxid[wxid]
	delete(h.slotsByWxid, wxid)
	for cid, s := range h.slotsByCID {
		if s == slot || s.BoundWxid == wxid {
			delete(h.slotsByCID, cid)
		}
	}
	if slot != nil && slot.DisplayNum > 0 {
		delete(h.usedDisplay, slot.DisplayNum)
	}
	h.mu.Unlock()

	if slot != nil {
		h.stopSlotProcesses(slot)
		if slot.HomeDir != "" {
			_ = os.RemoveAll(slot.HomeDir)
		}
	}
	clean := filepath.Base(wxid)
	if clean != "" && clean != "." && clean != ".." {
		_ = os.Remove(filepath.Join(h.cfg.DataDir, "keys", clean+".json"))
		_ = os.RemoveAll(filepath.Join(h.cfg.DataDir, "decrypted", clean))
	}
	return nil
}

func chownRecursive(root string, uid, gid int) {
	_ = filepath.WalkDir(root, func(p string, _ os.DirEntry, err error) error {
		if err == nil {
			_ = os.Chown(p, uid, gid)
		}
		return nil
	})
}

func ensureAncestorsTraversable(dir string) {
	cur := filepath.Clean(dir)
	for i := 0; i < 8 && cur != "/" && cur != "."; i++ {
		if st, err := os.Stat(cur); err == nil && st.IsDir() {
			mode := st.Mode().Perm()
			if (mode & 0o005) != 0o005 {
				_ = os.Chmod(cur, mode|0o755)
			}
		}
		cur = filepath.Dir(cur)
	}
}

func buildIsolatedSlotEnv(displayStr string, slotHome string, runUserName string) []string {
	runtimeDir := filepath.Join(slotHome, ".run")
	configDir := filepath.Join(slotHome, ".config")
	dataDir := filepath.Join(slotHome, ".local", "share")
	cacheDir := filepath.Join(slotHome, ".cache")
	for _, d := range []string{runtimeDir, configDir, dataDir, cacheDir, filepath.Join(slotHome, "Documents")} {
		_ = os.MkdirAll(d, 0o755)
	}
	_ = os.Chmod(runtimeDir, 0o700)

	var env []string
	for _, kv := range os.Environ() {
		k := kv
		if idx := strings.IndexByte(kv, '='); idx >= 0 {
			k = kv[:idx]
		}
		switch k {
		case "HOME", "USER", "LOGNAME", "DISPLAY", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
			"XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "QT_QPA_PLATFORM",
			"QT_X11_NO_MITSHM", "QT_XCB_NO_MITSHM":
			continue
		default:
			env = append(env, kv)
		}
	}
	if runUserName == "" {
		runUserName = "node"
	}
	env = append(env,
		"DISPLAY="+displayStr,
		"HOME="+slotHome,
		"USER="+runUserName,
		"LOGNAME="+runUserName,
		"XDG_CONFIG_HOME="+configDir,
		"XDG_DATA_HOME="+dataDir,
		"XDG_CACHE_HOME="+cacheDir,
		"XDG_RUNTIME_DIR="+runtimeDir,
		"QT_QPA_PLATFORM=xcb",
		"LANG=zh_CN.UTF-8",
	)
	return env
}

func (h *Host) resolveSlotPrivilege() (string, *syscall.Credential, int, int) {
	runUserName := os.Getenv("USER")
	if os.Geteuid() == 0 && h.cfg.RunAsUser != "" {
		if u, err := user.Lookup(h.cfg.RunAsUser); err == nil {
			uid, _ := strconv.Atoi(u.Uid)
			gid, _ := strconv.Atoi(u.Gid)
			if uid > 0 {
				return u.Username, &syscall.Credential{
					Uid: uint32(uid),
					Gid: uint32(gid),
				}, uid, gid
			}
		}
	}
	if runUserName == "" {
		runUserName = h.cfg.RunAsUser
	}
	return runUserName, nil, 0, 0
}

func (h *Host) ensureSlotProcesses(slot *accountSlot) error {
	displayStr := ":" + strconv.Itoa(slot.DisplayNum)
	_ = os.MkdirAll("/tmp/.X11-unix", 0o1777)
	_ = os.Chmod("/tmp/.X11-unix", 0o1777)

	runUserName, cred, uid, gid := h.resolveSlotPrivilege()

	if slot.xvfbCmd == nil || slot.xvfbCmd.ProcessState != nil {
		started := false
		if cred != nil {
			xvfbUser := exec.Command(h.cfg.XvfbBin, displayStr, "-screen", "0", "640x680x24", "-ac", "-nolisten", "tcp")
			xvfbUser.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Credential: cred}
			if xvfbUser.Start() == nil {
				time.Sleep(220 * time.Millisecond)
				if xvfbUser.Process != nil && syscall.Kill(xvfbUser.Process.Pid, 0) == nil {
					slot.xvfbCmd = xvfbUser
					started = true
				}
			}
		}
		if !started {
			xvfb := exec.Command(h.cfg.XvfbBin, displayStr, "-screen", "0", "640x680x24", "-ac", "-nolisten", "tcp")
			xvfb.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
			if err := xvfb.Start(); err != nil {
				return fmt.Errorf("xwechat: start Xvfb %s failed: %w", displayStr, err)
			}
			slot.xvfbCmd = xvfb
			time.Sleep(220 * time.Millisecond)
		}
	}
	if slot.wechatCmd == nil || slot.wechatCmd.ProcessState != nil {
		env := buildIsolatedSlotEnv(displayStr, slot.HomeDir, runUserName)
		sysAttr := &syscall.SysProcAttr{Setpgid: true}
		if cred != nil {
			ensureAncestorsTraversable(slot.HomeDir)
			chownRecursive(slot.HomeDir, uid, gid)
			sysAttr.Credential = cred
		}

		args := []string{h.cfg.WeChatBin}
		if dbusBin, err := exec.LookPath("dbus-run-session"); err == nil && dbusBin != "" {
			args = []string{dbusBin, "--", h.cfg.WeChatBin}
		}

		logFile, _ := os.OpenFile(filepath.Join(slot.HomeDir, "wechat-slot.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		cmd := exec.Command(args[0], args[1:]...)
		cmd.Dir = slot.HomeDir
		cmd.SysProcAttr = sysAttr
		cmd.Env = env
		if logFile != nil {
			cmd.Stdout = logFile
			cmd.Stderr = logFile
		}
		if err := cmd.Start(); err != nil {
			if logFile != nil {
				_ = logFile.Close()
			}
			return fmt.Errorf("xwechat: start official WeChat failed: %w", err)
		}
		if logFile != nil {
			_ = logFile.Close()
		}
		slot.wechatCmd = cmd
		go h.startAutoKeyCapture(slot)
	}
	return nil
}

func (h *Host) startAutoKeyCapture(slot *accountSlot) {
	if slot == nil {
		return
	}
	h.mu.Lock()
	alreadyHasPass := slot.PassphraseHex != ""
	bound := slot.BoundWxid
	homeDir := slot.HomeDir
	h.mu.Unlock()
	if alreadyHasPass {
		return
	}
	if bound != "" {
		if passHex, _, _ := h.loadCachedKeys(bound); passHex != "" {
			return
		}
	}
	scriptPath := os.Getenv("AMICITE_KEY_CAPTURE_SCRIPT")
	if scriptPath == "" {
		scriptPath = "/usr/local/bin/wcdb-auto-capture.py"
	}
	if _, err := os.Stat(scriptPath); err != nil {
		return
	}
	var targetPID int
	for i := 0; i < 30; i++ {
		time.Sleep(300 * time.Millisecond)
		h.mu.Lock()
	if slot.PassphraseHex != "" {
		h.mu.Unlock()
		return
	}
	if !slot.lastKeyScan.IsZero() && time.Since(slot.lastKeyScan) < 60*time.Second {
		h.mu.Unlock()
		return
	}
	slot.lastKeyScan = time.Now()
	h.mu.Unlock()

	pids := findSlotWeChatPIDs(slot)
		if len(pids) > 0 {
			targetPID = pids[0]
			break
		}
	}
	if targetPID <= 0 {
		return
	}
	protoAddr := os.Getenv("AMICITE_PROTO_ADDR")
	if protoAddr == "" {
		protoAddr = ":20365"
	}
	if strings.HasPrefix(protoAddr, ":") {
		protoAddr = "127.0.0.1" + protoAddr
	}
	apiURL := "http://" + protoAddr + "/api/wx/db_key"
	capCmd := exec.Command("python3", scriptPath,
		"--pid", strconv.Itoa(targetPID),
		"--home", homeDir,
		"--api", apiURL,
	)
	capCmd.Stdout = os.Stderr
	capCmd.Stderr = os.Stderr
	h.mu.Lock()
	if slot.captureCmd != nil && slot.captureCmd.Process != nil {
		_ = slot.captureCmd.Process.Kill()
	}
	slot.captureCmd = capCmd
	h.mu.Unlock()
	_ = capCmd.Run()
}

func (h *Host) stopSlotProcesses(slot *accountSlot) {
	if slot.wechatCmd != nil && slot.wechatCmd.Process != nil {
		pgid := slot.wechatCmd.Process.Pid
		_ = syscall.Kill(-pgid, syscall.SIGTERM)
		_ = slot.wechatCmd.Process.Signal(syscall.SIGTERM)
	}
	if slot.captureCmd != nil && slot.captureCmd.Process != nil {
		_ = slot.captureCmd.Process.Kill()
		slot.captureCmd = nil
	}
	for _, cmd := range []*exec.Cmd{slot.wechatCmd, slot.xvfbCmd} {
		if cmd != nil && cmd.Process != nil {
			_ = cmd.Process.Signal(syscall.SIGTERM)
			done := make(chan struct{})
			go func(c *exec.Cmd) {
				_, _ = c.Process.Wait()
				close(done)
			}(cmd)
			select {
			case <-done:
			case <-time.After(1200 * time.Millisecond):
				if cmd == slot.wechatCmd {
					_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				}
				_ = cmd.Process.Kill()
			}
		}
	}
	slot.wechatCmd = nil
	slot.xvfbCmd = nil
}

// FindQRCodeBounds locates a square QR code matrix inside an RGBA image,
// tolerating mid-grey/semi-transparent WeChat 4.x QR modules (lum < 115) while strictly rejecting
// low-contrast blurred loading placeholders via a mandatory contrast spread check (>= 80).
func FindQRCodeBounds(img *image.RGBA) (image.Rectangle, bool) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 72 || h < 72 {
		return image.Rectangle{}, false
	}

	rowTrans := make([]int, h)
	colTrans := make([]int, w)

	pixelLum := func(x, y int) int {
		c := img.RGBAAt(b.Min.X+x, b.Min.Y+y)
		return (int(c.R)*299 + int(c.G)*587 + int(c.B)*114) / 1000
	}

	for y := 0; y < h; y++ {
		prev := 0
		for x := 0; x < w; x++ {
			lum := pixelLum(x, y)
			cur := 0
			if lum < 115 {
				cur = 1
			} else if lum > 195 {
				cur = 2
			}
			if cur != 0 && prev != 0 && cur != prev {
				rowTrans[y]++
			}
			if cur != 0 {
				prev = cur
			}
		}
	}

	for x := 0; x < w; x++ {
		prev := 0
		for y := 0; y < h; y++ {
			lum := pixelLum(x, y)
			cur := 0
			if lum < 115 {
				cur = 1
			} else if lum > 195 {
				cur = 2
			}
			if cur != 0 && prev != 0 && cur != prev {
				colTrans[x]++
			}
			if cur != 0 {
				prev = cur
			}
		}
	}

	bestRun := func(counts []int, minTrans int) (int, int, bool) {
		bestStart, bestEnd := 0, 0
		curStart := -1
		gap := 0
		for i, c := range counts {
			if c >= minTrans {
				if curStart < 0 {
					curStart = i
				}
				gap = 0
				if i-curStart > bestEnd-bestStart {
					bestStart, bestEnd = curStart, i
				}
			} else if curStart >= 0 {
				gap++
				if gap > 8 {
					curStart = -1
					gap = 0
				}
			}
		}
		if bestEnd-bestStart >= 72 {
			return bestStart, bestEnd, true
		}
		return 0, 0, false
	}

	y0, y1, okY := bestRun(rowTrans, 14)
	x0, x1, okX := bestRun(colTrans, 14)
	if !okY || !okX {
		return image.Rectangle{}, false
	}
	qrW := x1 - x0
	qrH := y1 - y0
	if float64(qrW) < float64(qrH)*0.75 || float64(qrW) > float64(qrH)*1.33 {
		return image.Rectangle{}, false
	}

	// Verify real contrast spread (p90 - p10 >= 80) inside candidate box to guarantee placeholders never pass
	var hist [256]int
	totalPx := 0
	for y := y0; y <= y1 && y < h; y++ {
		for x := x0; x <= x1 && x < w; x++ {
			hist[pixelLum(x, y)]++
			totalPx++
		}
	}
	if totalPx == 0 {
		return image.Rectangle{}, false
	}
	p10, p90 := percentileFromHist(hist[:], totalPx, 0.10), percentileFromHist(hist[:], totalPx, 0.90)
	if p90-p10 < 80 {
		return image.Rectangle{}, false
	}

	// Expand outward until hitting the white quiet zone so outer 1-module finder bars
	// (which have < 14 transitions) are never clipped on any of the 4 edges.
	thresh := (p10 + p90) / 2
	if thresh < 85 {
		thresh = 85
	} else if thresh > 205 {
		thresh = 205
	}
	rowHasDark := func(y, xMin, xMax int) bool {
		if y < 0 || y >= h {
			return false
		}
		if xMin < 0 {
			xMin = 0
		}
		if xMax >= w {
			xMax = w - 1
		}
		cnt := 0
		for x := xMin; x <= xMax; x++ {
			if pixelLum(x, y) <= thresh {
				cnt++
				if cnt >= 3 {
					return true
				}
			}
		}
		return false
	}
	colHasDark := func(x, yMin, yMax int) bool {
		if x < 0 || x >= w {
			return false
		}
		if yMin < 0 {
			yMin = 0
		}
		if yMax >= h {
			yMax = h - 1
		}
		cnt := 0
		for y := yMin; y <= yMax; y++ {
			if pixelLum(x, y) <= thresh {
				cnt++
				if cnt >= 3 {
					return true
				}
			}
		}
		return false
	}
	span := qrW
	if qrH > span {
		span = qrH
	}
	maxExpand := span / 2
	if maxExpand < 24 {
		maxExpand = 24
	}
	maxGap := span / 12
	if maxGap < 10 {
		maxGap = 10
	}
	for pass := 0; pass < 2; pass++ {
		startY0, startY1 := y0, y1
		gap := 0
		for y := startY0 - 1; y >= 0 && startY0-y <= maxExpand; y-- {
			if rowHasDark(y, x0, x1) {
				y0 = y
				gap = 0
			} else {
				gap++
				if gap > maxGap {
					break
				}
			}
		}
		gap = 0
		for y := startY1 + 1; y < h && y-startY1 <= maxExpand; y++ {
			if rowHasDark(y, x0, x1) {
				y1 = y
				gap = 0
			} else {
				gap++
				if gap > maxGap {
					break
				}
			}
		}
		startX0, startX1 := x0, x1
		gap = 0
		for x := startX0 - 1; x >= 0 && startX0-x <= maxExpand; x-- {
			if colHasDark(x, y0, y1) {
				x0 = x
				gap = 0
			} else {
				gap++
				if gap > maxGap {
					break
				}
			}
		}
		gap = 0
		for x := startX1 + 1; x < w && x-startX1 <= maxExpand; x++ {
			if colHasDark(x, y0, y1) {
				x1 = x
				gap = 0
			} else {
				gap++
				if gap > maxGap {
					break
				}
			}
		}
	}

	rect := image.Rect(b.Min.X+x0, b.Min.Y+y0, b.Min.X+x1+1, b.Min.Y+y1+1).Intersect(b)
	return rect, !rect.Empty()
}

func percentileFromHist(hist []int, total int, ratio float64) int {
	target := int(float64(total) * ratio)
	acc := 0
	for lum, cnt := range hist {
		acc += cnt
		if acc >= target {
			return lum
		}
	}
	return 255
}

func cropSubImage(src *image.RGBA, r image.Rectangle) *image.RGBA {
	inter := src.Bounds().Intersect(r)
	out := image.NewRGBA(image.Rect(0, 0, inter.Dx(), inter.Dy()))
	for y := inter.Min.Y; y < inter.Max.Y; y++ {
		for x := inter.Min.X; x < inter.Max.X; x++ {
			out.SetRGBA(x-inter.Min.X, y-inter.Min.Y, src.RGBAAt(x, y))
		}
	}
	return out
}

// EnhanceQRImage converts a cropped (potentially greyish / anti-aliased / semi-transparent) QR matrix
// into a razor-sharp pure-#000000 on pure-#FFFFFF QR image with a clean white quiet zone and
// integer nearest-neighbor upscaling so Retina displays render zero blur or grey haze.
func EnhanceQRImage(src *image.RGBA, quietPad int, scale int) *image.RGBA {
	if src == nil {
		return nil
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return src
	}
	if quietPad < 0 {
		quietPad = 0
	}
	if scale < 1 {
		scale = 1
	}

	var hist [256]int
	total := w * h
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := src.RGBAAt(x, y)
			lum := (int(c.R)*299 + int(c.G)*587 + int(c.B)*114) / 1000
			hist[lum]++
		}
	}
	p10 := percentileFromHist(hist[:], total, 0.10)
	p90 := percentileFromHist(hist[:], total, 0.90)
	thresh := (p10 + p90) / 2
	if thresh < 85 {
		thresh = 85
	} else if thresh > 205 {
		thresh = 205
	}

	baseW := w + quietPad*2
	baseH := h + quietPad*2
	outW := baseW * scale
	outH := baseH * scale
	out := image.NewRGBA(image.Rect(0, 0, outW, outH))
	draw.Draw(out, out.Bounds(), image.White, image.Point{}, draw.Src)

	black := color.RGBA{R: 0, G: 0, B: 0, A: 255}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			c := src.RGBAAt(b.Min.X+x, b.Min.Y+y)
			lum := (int(c.R)*299 + int(c.G)*587 + int(c.B)*114) / 1000
			if lum <= thresh {
				ox0 := (quietPad + x) * scale
				oy0 := (quietPad + y) * scale
				for dy := 0; dy < scale; dy++ {
					for dx := 0; dx < scale; dx++ {
						out.SetRGBA(ox0+dx, oy0+dy, black)
					}
				}
			}
		}
	}
	return out
}

var (
	pngHeaderSig  = []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	pngTrailerSig = []byte{'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82}
	jpgHeaderSig  = []byte{0xff, 0xd8, 0xff}
	jpgTrailerSig = []byte{0xff, 0xd9}
)

func compositeWithWhiteQuietZone(src image.Image, pad int) (*image.RGBA, bool) {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 72 || h < 72 || w > 540 || h > 540 {
		return nil, false
	}
	if float64(w) < float64(h)*0.75 || float64(w) > float64(h)*1.33 {
		return nil, false
	}
	flat := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(flat, flat.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(flat, flat.Bounds(), src, b.Min, draw.Over)

	qrRect, ok := FindQRCodeBounds(flat)
	if !ok {
		return nil, false
	}
	cropped := cropSubImage(flat, qrRect)
	scale := 2
	if cropped.Bounds().Dx() >= 280 {
		scale = 1
	}
	return EnhanceQRImage(cropped, pad, scale), true
}

// ExtractQRImageFromMemoryChunk scans a raw process heap chunk for an authentic GetLoginQRCodeResponse
// PNG or JPEG QR matrix, binarizing and integer-upscaling onto a crisp pure-white quiet-zone canvas.
func ExtractQRImageFromMemoryChunk(chunk []byte) (string, bool) {
	const maxQRBytes = 65536

	for pos := 0; pos < len(chunk); {
		i := bytes.Index(chunk[pos:], pngHeaderSig)
		if i < 0 {
			break
		}
		start := pos + i
		pos = start + len(pngHeaderSig)
		searchEnd := start + maxQRBytes
		if searchEnd > len(chunk) {
			searchEnd = len(chunk)
		}
		j := bytes.Index(chunk[pos:searchEnd], pngTrailerSig)
		if j < 0 || j < 180 {
			continue
		}
		rawPNG := chunk[start : pos+j+len(pngTrailerSig)]
		img, err := png.Decode(bytes.NewReader(rawPNG))
		if err != nil {
			continue
		}
		if cleanQR, ok := compositeWithWhiteQuietZone(img, 12); ok {
			var buf bytes.Buffer
			if png.Encode(&buf, cleanQR) == nil {
				return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), true
			}
		}
	}

	for pos := 0; pos < len(chunk); {
		i := bytes.Index(chunk[pos:], jpgHeaderSig)
		if i < 0 {
			break
		}
		start := pos + i
		pos = start + len(jpgHeaderSig)
		searchEnd := start + maxQRBytes
		if searchEnd > len(chunk) {
			searchEnd = len(chunk)
		}
		j := bytes.Index(chunk[pos:searchEnd], jpgTrailerSig)
		if j < 0 || j < 350 {
			continue
		}
		rawJPG := chunk[start : pos+j+len(jpgTrailerSig)]
		img, err := jpeg.Decode(bytes.NewReader(rawJPG))
		if err != nil {
			continue
		}
		if cleanQR, ok := compositeWithWhiteQuietZone(img, 12); ok {
			var buf bytes.Buffer
			if png.Encode(&buf, cleanQR) == nil {
				return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), true
			}
		}
	}

	return "", false
}

func (h *Host) extractQRFromSlotMemory(slot *accountSlot) (string, bool) {
	if slot == nil {
		return "", false
	}
	pids := findSlotWeChatPIDs(slot)
	if len(pids) == 0 {
		return "", false
	}
	const chunkBytes = 4 * 1024 * 1024
	const overlapBytes = 64 * 1024
	buf := make([]byte, chunkBytes+overlapBytes)

	for _, pid := range pids {
		mapsFile, err := os.Open(fmt.Sprintf("/proc/%d/maps", pid))
		if err != nil {
			continue
		}
		memFile, err := os.Open(fmt.Sprintf("/proc/%d/mem", pid))
		if err != nil {
			_ = mapsFile.Close()
			continue
		}

		foundURI := ""
		scanner := bufio.NewScanner(mapsFile)
		for scanner.Scan() && foundURI == "" {
			fields := strings.Fields(scanner.Text())
			if len(fields) < 2 || !strings.HasPrefix(fields[1], "rw-p") {
				continue
			}
			if len(fields) >= 6 && strings.HasPrefix(fields[5], "/") && !strings.Contains(fields[5], "heap") {
				continue
			}
			addrParts := strings.SplitN(fields[0], "-", 2)
			if len(addrParts) != 2 {
				continue
			}
			startAddr, err1 := strconv.ParseUint(addrParts[0], 16, 64)
			endAddr, err2 := strconv.ParseUint(addrParts[1], 16, 64)
			if err1 != nil || err2 != nil || endAddr <= startAddr || (endAddr-startAddr) > 256*1024*1024 {
				continue
			}
			for offset := startAddr; offset < endAddr; offset += chunkBytes {
				toRead := int(endAddr - offset)
				if toRead > len(buf) {
					toRead = len(buf)
				}
				n, _ := memFile.ReadAt(buf[:toRead], int64(offset))
				if n > 256 {
					if uri, ok := ExtractQRImageFromMemoryChunk(buf[:n]); ok {
						foundURI = uri
						break
					}
				}
			}
		}
		_ = memFile.Close()
		_ = mapsFile.Close()
		if foundURI != "" {
			return foundURI, true
		}
	}
	return "", false
}

func (h *Host) waitAndCaptureQR(ctx context.Context, slot *accountSlot) (string, error) {
	displayStr := ":" + strconv.Itoa(slot.DisplayNum)
	started := time.Now()
	deadline := started.Add(35 * time.Second)
	var lastErr error
	tick := 0

	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		default:
		}
		tick++

		// Engine A: X11 framebuffer capture + high-contrast QR binarizer & 2x nearest-neighbor upscaler
		cmd := exec.CommandContext(ctx, h.cfg.XwdBin, "-root", "-silent", "-display", displayStr)
		rawXWD, err := cmd.Output()
		if err == nil && len(rawXWD) > 128 {
			img, nonBlank, decErr := DecodeXWDToImage(rawXWD, h.cfg.QRRegion)
			if decErr == nil && nonBlank {
				if h.cfg.QRRegion != nil {
					sharp := EnhanceQRImage(img, 8, 2)
					var buf bytes.Buffer
					if png.Encode(&buf, sharp) == nil {
						return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
					}
				}
				if qrBounds, found := FindQRCodeBounds(img); found {
					cropped := cropSubImage(img, qrBounds)
					scale := 2
					if cropped.Bounds().Dx() >= 280 {
						scale = 1
					}
					sharp := EnhanceQRImage(cropped, 12, scale)
					var buf bytes.Buffer
					if png.Encode(&buf, sharp) == nil {
						return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
					}
				}
			}
			lastErr = decErr
		} else {
			lastErr = err
		}

		// Engine B: Direct /proc/<pid>/mem lossless GetLoginQRCodeResponse PNG/JPEG heap extraction + high-contrast sharpening
		if tick%2 == 0 && time.Since(started) >= 450*time.Millisecond {
			if uri, ok := h.extractQRFromSlotMemory(slot); ok {
				return uri, nil
			}
		}

		time.Sleep(260 * time.Millisecond)
	}
	if lastErr != nil {
		return "", fmt.Errorf("xwechat: capture QR matrix timed out: %w", lastErr)
	}
	return "", errors.New("xwechat: WeChat QR matrix did not finish loading within 35s (check container outbound network to weixin.qq.com)")
}

type persistedKeysDoc struct {
	Wxid          string            `json:"wxid"`
	PassphraseHex string            `json:"passphrase_hex,omitempty"`
	RawKeyHex         string            `json:"raw_key_hex,omitempty"`
	DBKeys            map[string]string `json:"db_keys,omitempty"`
	ImgAESKeyHex      string            `json:"img_aes_key_hex,omitempty"`
	ImgXorKey         int               `json:"img_xor_key,omitempty"`
	PassphraseHistory []string          `json:"passphrase_history,omitempty"`
	UpdatedAt         int64             `json:"updated_at"`
}

func (h *Host) loadCachedKeys(wxid string) (string, string, map[string]string) {
	p := filepath.Join(h.cfg.DataDir, "keys", filepath.Base(wxid)+".json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return "", "", make(map[string]string)
	}
	var doc persistedKeysDoc
	if json.Unmarshal(raw, &doc) == nil {
		if doc.DBKeys == nil {
			doc.DBKeys = make(map[string]string)
		}
		return strings.ToLower(strings.TrimSpace(doc.PassphraseHex)), strings.ToLower(strings.TrimSpace(doc.RawKeyHex)), doc.DBKeys
	}
	return "", "", make(map[string]string)
}

func (h *Host) loadCachedImgKeys(wxid string) ([]byte, byte) {
	p := filepath.Join(h.cfg.DataDir, "keys", filepath.Base(wxid)+".json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil, 0
	}
	var doc persistedKeysDoc
	if json.Unmarshal(raw, &doc) != nil {
		return nil, 0
	}
	var aesKey []byte
	if hexStr := strings.TrimSpace(doc.ImgAESKeyHex); hexStr != "" {
		if b, err := hex.DecodeString(hexStr); err == nil && len(b) == 16 {
			aesKey = b
		}
	}
	var xorKey byte
	if doc.ImgXorKey > 0 && doc.ImgXorKey <= 255 {
		xorKey = byte(doc.ImgXorKey)
	}
	return aesKey, xorKey
}

func (h *Host) saveCachedKeys(wxid string, passphraseHex string, rawKeyHex string, dbKeys map[string]string) {
	p := filepath.Join(h.cfg.DataDir, "keys", filepath.Base(wxid)+".json")
	var prev persistedKeysDoc
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &prev)
	}
	passNorm := strings.ToLower(strings.TrimSpace(passphraseHex))
	mergedDBKeys := make(map[string]string, len(prev.DBKeys)+len(dbKeys))
	for k, v := range prev.DBKeys {
		mergedDBKeys[k] = v
	}
	for k, v := range dbKeys {
		mergedDBKeys[k] = v
	}
	merged := persistedKeysDoc{
		Wxid:              wxid,
		PassphraseHex:     passNorm,
		RawKeyHex:         strings.ToLower(strings.TrimSpace(rawKeyHex)),
		DBKeys:            mergedDBKeys,
		ImgAESKeyHex:      prev.ImgAESKeyHex,
		ImgXorKey:         prev.ImgXorKey,
		PassphraseHistory: appendUniqueStr(prev.PassphraseHistory, passNorm),
		UpdatedAt:         time.Now().Unix(),
	}
	doc, err := json.MarshalIndent(merged, "", "  ")
	if err == nil {
		_ = os.WriteFile(p, doc, 0o600)
	}
}

func findSlotWeChatPIDs(slot *accountSlot) []int {
	var pids []int
	seen := make(map[int]bool)
	needle := []byte("HOME=" + slot.HomeDir + "\x00")
	entries, err := os.ReadDir("/proc")
	if err == nil {
		for _, ent := range entries {
			if !ent.IsDir() {
				continue
			}
			pid, perr := strconv.Atoi(ent.Name())
			if perr != nil || pid <= 1 {
				continue
			}
			exeLink, _ := os.Readlink(filepath.Join("/proc", ent.Name(), "exe"))
			if !strings.Contains(strings.ToLower(filepath.Base(exeLink)), "wechat") {
				continue
			}
			envBytes, rerr := os.ReadFile(filepath.Join("/proc", ent.Name(), "environ"))
			if rerr == nil && bytes.Contains(envBytes, needle) {
				seen[pid] = true
				pids = append(pids, pid)
			}
		}
	}
	if slot.wechatCmd != nil && slot.wechatCmd.Process != nil && !seen[slot.wechatCmd.Process.Pid] {
		pids = append(pids, slot.wechatCmd.Process.Pid)
	}
	return pids
}

func (h *Host) tryExtractAndCacheSQLCipherKeys(slot *accountSlot, wxid string) {
	h.mu.Lock()
	if slot.DBKeys == nil {
		slot.DBKeys = make(map[string]string)
	}
	needLoad := slot.PassphraseHex == "" && slot.RawKeyHex == "" && len(slot.DBKeys) == 0
	h.mu.Unlock()

	if needLoad {
		passHex, rawKey, dbKeys := h.loadCachedKeys(wxid)
		h.mu.Lock()
		if passHex != "" && slot.PassphraseHex == "" {
			slot.PassphraseHex = passHex
		}
		if rawKey != "" && slot.RawKeyHex == "" {
			slot.RawKeyHex = rawKey
		}
		for k, v := range dbKeys {
			if slot.DBKeys[k] == "" {
				slot.DBKeys[k] = v
			}
		}
		h.mu.Unlock()
	}

	pids := findSlotWeChatPIDs(slot)
	if len(pids) == 0 {
		return
	}
	_, storageDir := findAccountStorageDir(slot.HomeDir, wxid)
	if storageDir == "" {
		return
	}
	changed := false
	_ = filepath.WalkDir(storageDir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".db") {
			return nil
		}
		rel, relErr := filepath.Rel(storageDir, path)
		if relErr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		h.mu.Lock()
		already := slot.DBKeys[rel] != ""
		h.mu.Unlock()
		if already {
			return nil
		}
		if info, stErr := d.Info(); stErr != nil || info.Size() < sqlcipher4.DefaultPageSize {
			return nil
		}
		for _, pid := range pids {
			if keyBytes, scanErr := sqlcipher4.ScanLinuxProcessMemory(pid, path); scanErr == nil && len(keyBytes) == sqlcipher4.KeySize {
				khex := hex.EncodeToString(keyBytes)
				h.mu.Lock()
				slot.DBKeys[rel] = khex
				if slot.RawKeyHex == "" || rel == "contact/contact.db" {
					slot.RawKeyHex = khex
				}
				slot.KeyRequired = false
				h.mu.Unlock()
				changed = true
				break
			}
		}
		return nil
	})
	if changed {
		h.mu.Lock()
		passHex := slot.PassphraseHex
		rawHex := slot.RawKeyHex
		cpKeys := make(map[string]string, len(slot.DBKeys))
		for k, v := range slot.DBKeys {
			cpKeys[k] = v
		}
		h.mu.Unlock()
		h.saveCachedKeys(wxid, passHex, rawHex, cpKeys)
	}
}

func maskShift(mask uint32) uint {
	if mask == 0 {
		return 0
	}
	var s uint
	for (mask & 1) == 0 {
		mask >>= 1
		s++
	}
	return s
}

func DecodeXWDToImage(xwd []byte, crop *image.Rectangle) (*image.RGBA, bool, error) {
	if len(xwd) < 100 {
		return nil, false, ErrInvalidXWD
	}
	headerSize := int(binary.BigEndian.Uint32(xwd[0:4]))
	version := binary.BigEndian.Uint32(xwd[4:8])
	pixmapFormat := binary.BigEndian.Uint32(xwd[8:12])
	width := int(binary.BigEndian.Uint32(xwd[16:20]))
	height := int(binary.BigEndian.Uint32(xwd[20:24]))
	byteOrder := binary.BigEndian.Uint32(xwd[28:32])
	bitsPerPixel := int(binary.BigEndian.Uint32(xwd[44:48]))
	bytesPerLine := int(binary.BigEndian.Uint32(xwd[48:52]))
	redMask := binary.BigEndian.Uint32(xwd[56:60])
	greenMask := binary.BigEndian.Uint32(xwd[60:64])
	blueMask := binary.BigEndian.Uint32(xwd[64:68])
	ncolors := int(binary.BigEndian.Uint32(xwd[76:80]))

	if version != xwdHeaderVersion || pixmapFormat != zPixmapFormat || headerSize < 100 {
		return nil, false, ErrInvalidXWD
	}
	if width <= 0 || height <= 0 || width > 4096 || height > 4096 {
		return nil, false, ErrInvalidXWD
	}
	if bitsPerPixel != 24 && bitsPerPixel != 32 {
		return nil, false, ErrInvalidXWD
	}
	pixelOffset := headerSize + ncolors*12
	if bytesPerLine <= 0 {
		bytesPerLine = width * (bitsPerPixel / 8)
	}
	if pixelOffset+bytesPerLine*height > len(xwd) {
		return nil, false, ErrInvalidXWD
	}

	rShift := maskShift(redMask)
	gShift := maskShift(greenMask)
	bShift := maskShift(blueMask)
	if redMask == 0 && greenMask == 0 && blueMask == 0 {
		redMask, rShift = 0x00ff0000, 16
		greenMask, gShift = 0x0000ff00, 8
		blueMask, bShift = 0x000000ff, 0
	}

	bounds := image.Rect(0, 0, width, height)
	if crop != nil {
		inter := bounds.Intersect(*crop)
		if !inter.Empty() {
			bounds = inter
		}
	}

	outImg := image.NewRGBA(image.Rect(0, 0, bounds.Dx(), bounds.Dy()))
	bpp := bitsPerPixel / 8
	var firstPixel uint32
	hasVariance := false

	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		rowStart := pixelOffset + y*bytesPerLine
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			off := rowStart + x*bpp
			var px uint32
			if bpp == 4 {
				if byteOrder == 1 {
					px = binary.BigEndian.Uint32(xwd[off : off+4])
				} else {
					px = binary.LittleEndian.Uint32(xwd[off : off+4])
				}
			} else {
				if byteOrder == 1 {
					px = uint32(xwd[off])<<16 | uint32(xwd[off+1])<<8 | uint32(xwd[off+2])
				} else {
					px = uint32(xwd[off+2])<<16 | uint32(xwd[off+1])<<8 | uint32(xwd[off])
				}
			}
			r := uint8((px & redMask) >> rShift)
			g := uint8((px & greenMask) >> gShift)
			b := uint8((px & blueMask) >> bShift)
			rgb := uint32(r)<<16 | uint32(g)<<8 | uint32(b)
			if x == bounds.Min.X && y == bounds.Min.Y {
				firstPixel = rgb
			} else if rgb != firstPixel {
				hasVariance = true
			}
			outImg.SetRGBA(x-bounds.Min.X, y-bounds.Min.Y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}
	return outImg, hasVariance, nil
}

func DecodeXWDToPNG(xwd []byte, crop *image.Rectangle) ([]byte, bool, error) {
	img, hasVariance, err := DecodeXWDToImage(xwd, crop)
	if err != nil {
		return nil, false, err
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, false, err
	}
	return buf.Bytes(), hasVariance, nil
}

func DecodeXWDToJPEG(xwd []byte, quality int) ([]byte, int, int, error) {
	img, _, err := DecodeXWDToImage(xwd, nil)
	if err != nil {
		return nil, 0, 0, err
	}
	if quality <= 0 || quality > 100 {
		quality = 80
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return nil, 0, 0, err
	}
	return buf.Bytes(), img.Bounds().Dx(), img.Bounds().Dy(), nil
}

func appendUniqueStr(list []string, val string) []string {
	if val == "" {
		return list
	}
	for _, s := range list {
		if s == val {
			return list
		}
	}
	return append(list, val)
}
