package wxsupervisor

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"amicite-protocol/internal/signer"
)

type Config struct {
	BinPath        string
	WorkDir        string
	SharesDir      string
	UpstreamURL    string
	KeepSvcTxt     bool
	StartupTimeout time.Duration
}

// Supervisor wraps and supervises the Mac-WeChat-3.8 protocol core (`WxBackup` + headless `chrome-linux`
// slider captcha + LAN 8015/8011 BakChat server) under a pure-Go control plane.
type Supervisor struct {
	cfg    Config
	bridge *signer.UpstreamBridgeSigner

	restartMu sync.Mutex
	mu        sync.Mutex
	cmd       *exec.Cmd
	procDone chan struct{}
	stopping bool
	restartN int
	ready    atomic.Bool

	stopLoopCh chan struct{}
	wg         sync.WaitGroup
}

func NewSupervisor(cfg Config) (*Supervisor, error) {
	if strings.TrimSpace(cfg.BinPath) == "" {
		cfg.BinPath = "/var/apps/WxBackup/var/WxBackup"
	}
	if strings.TrimSpace(cfg.WorkDir) == "" {
		cfg.WorkDir = filepath.Dir(cfg.BinPath)
	}
	if strings.TrimSpace(cfg.SharesDir) == "" {
		cfg.SharesDir = "/var/apps/WxBackup/shares"
	}
	if strings.TrimSpace(cfg.UpstreamURL) == "" {
		cfg.UpstreamURL = "http://127.0.0.1:20365"
	}
	if cfg.StartupTimeout <= 0 {
		cfg.StartupTimeout = 25 * time.Second
	}

	s := &Supervisor{
		cfg:        cfg,
		bridge:     signer.NewUpstreamBridgeSigner("go-wxbackup-mac-supervisor", cfg.UpstreamURL),
		stopLoopCh: make(chan struct{}),
	}
	if err := s.prepareEnvironment(); err != nil {
		return nil, err
	}
	if err := s.ensureProcessRunning(); err != nil {
		return nil, err
	}
	s.wg.Add(1)
	go s.watchdogLoop()
	return s, nil
}

func (s *Supervisor) Name() string            { return "go-wxbackup-mac-supervisor" }
func (s *Supervisor) UpstreamBaseURL() string { return s.cfg.UpstreamURL }

func (s *Supervisor) prepareEnvironment() error {
	for _, dir := range []string{
		s.cfg.WorkDir,
		filepath.Join(s.cfg.WorkDir, "dbs"),
		filepath.Join(s.cfg.WorkDir, "log2"),
		s.cfg.SharesDir,
	} {
		if err := os.MkdirAll(dir, 0o775); err != nil {
			return fmt.Errorf("wxsupervisor: mkdir %s: %w", dir, err)
		}
	}

	// Preserve offline Mac 3.8 `wx/core` ECDH signing: never leave a dead loopback `svc.txt`
	// when no live upstream svc passthrough is configured.
	if !s.cfg.KeepSvcTxt && strings.TrimSpace(os.Getenv("WX_SVC_UPSTREAM_URLS")) == "" {
		_ = os.Remove(filepath.Join(s.cfg.WorkDir, "svc.txt"))
	}

	// Ensure embedded headless Chrome for WeChat security slider verification (`status=12`) is unpacked.
	chromeZip := filepath.Join(s.cfg.WorkDir, "chrome-linux.zip")
	chromeBin := filepath.Join(s.cfg.WorkDir, "chrome-linux", "chrome")
	if _, err := os.Stat(chromeBin); err != nil {
		if st, zerr := os.Stat(chromeZip); zerr == nil && !st.IsDir() {
			log.Printf("[amicite-protocol] unpacking chrome-linux.zip for slider verification...")
			if uerr := unzipArchive(chromeZip, s.cfg.WorkDir); uerr != nil {
				log.Printf("[amicite-protocol] warning: unzip chrome-linux.zip failed: %v", uerr)
			}
		}
	}
	if st, err := os.Stat(chromeBin); err == nil && !st.IsDir() {
		_ = os.Chmod(chromeBin, 0o755)
	}
	return nil
}

func unzipArchive(zipPath, destDir string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()

	cleanDest := filepath.Clean(destDir) + string(os.PathSeparator)
	for _, f := range zr.File {
		target := filepath.Join(destDir, f.Name)
		if !strings.HasPrefix(filepath.Clean(target)+string(os.PathSeparator), cleanDest) && filepath.Clean(target) != filepath.Clean(destDir) {
			continue
		}
		if f.FileInfo().IsDir() {
			_ = os.MkdirAll(target, 0o755)
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		mode := f.Mode()
		if mode == 0 {
			mode = 0o755
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
		if err != nil {
			_ = rc.Close()
			return err
		}
		_, cerr := io.Copy(out, rc)
		_ = out.Close()
		_ = rc.Close()
		if cerr != nil {
			return cerr
		}
	}
	return nil
}

func (s *Supervisor) upstreamHostPort() string {
	u, err := url.Parse(s.cfg.UpstreamURL)
	if err != nil || u.Host == "" {
		return "127.0.0.1:20365"
	}
	return u.Host
}

func (s *Supervisor) isUpstreamTCPListening() bool {
	conn, err := net.DialTimeout("tcp", s.upstreamHostPort(), 400*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func (s *Supervisor) ensureProcessRunning() error {
	s.mu.Lock()
	if s.stopping {
		s.mu.Unlock()
		return errors.New("wxsupervisor is stopping")
	}
	if s.cmd != nil && s.procDone != nil {
		select {
		case <-s.procDone:
			s.cmd = nil
			s.procDone = nil
		default:
			s.mu.Unlock()
			return nil
		}
	}
	// If an external instance is already listening on 127.0.0.1:20365, attach cleanly without double-binding
	if s.isUpstreamTCPListening() {
		s.mu.Unlock()
		return nil
	}

	if _, err := os.Stat(s.cfg.BinPath); err != nil {
		s.mu.Unlock()
		return fmt.Errorf("wxsupervisor: Mac protocol binary missing at %s: %w", s.cfg.BinPath, err)
	}
	_ = os.Chmod(s.cfg.BinPath, 0o755)

	cmd := exec.Command(s.cfg.BinPath)
	cmd.Dir = s.cfg.WorkDir
	cmd.Env = os.Environ()
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		s.mu.Unlock()
		return fmt.Errorf("wxsupervisor: start %s failed: %w", s.cfg.BinPath, err)
	}
	done := make(chan struct{})
	s.cmd = cmd
	s.procDone = done
	s.mu.Unlock()

	go func(c *exec.Cmd, ch chan struct{}) {
		_ = c.Wait()
		s.ready.Store(false)
		close(ch)
	}(cmd, done)
	return nil
}

func (s *Supervisor) watchdogLoop() {
	defer s.wg.Done()
	ticker := time.NewTicker(1500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopLoopCh:
			return
		case <-ticker.C:
			_ = s.ensureProcessRunning()
		}
	}
}

func (s *Supervisor) waitReady(ctx context.Context) error {
	if err := s.ensureProcessRunning(); err != nil {
		return err
	}
	if s.ready.Load() {
		return nil
	}
	client := &http.Client{Timeout: 6000 * time.Millisecond}
	deadline := time.Now().Add(s.cfg.StartupTimeout)
	for time.Now().Before(deadline) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.cfg.UpstreamURL+"/api/wx/list", nil)
		if err == nil {
			resp, derr := client.Do(req)
			if derr == nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
				_ = resp.Body.Close()
				if resp.StatusCode < 500 {
					s.ready.Store(true)
					return nil
				}
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return fmt.Errorf("wxsupervisor: Mac protocol core at %s did not become ready within %s", s.cfg.UpstreamURL, s.cfg.StartupTimeout)
}

func (s *Supervisor) stopChildLocked() {
	s.ready.Store(false)
	cmd := s.cmd
	done := s.procDone
	s.cmd = nil
	s.procDone = nil
	if cmd == nil || cmd.Process == nil {
		return
	}
	pgid := cmd.Process.Pid
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	_ = cmd.Process.Signal(syscall.SIGTERM)
	exited := false
	if done != nil {
		select {
		case <-done:
			exited = true
		case <-time.After(1500 * time.Millisecond):
		}
	}
	if !exited {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		_ = cmd.Process.Kill()
		if done != nil {
			select {
			case <-done:
			case <-time.After(500 * time.Millisecond):
			}
		}
	}
	waitPortDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitPortDeadline) && s.isUpstreamTCPListening() {
		time.Sleep(40 * time.Millisecond)
	}
}

// RestartCore restarts the supervised Mac protocol child process cleanly on 1104 local rate-limit reset requests.
func (s *Supervisor) RestartCore(ctx context.Context) error {
	s.restartMu.Lock()
	defer s.restartMu.Unlock()
	s.mu.Lock()
	s.restartN++
	s.stopChildLocked()
	s.mu.Unlock()

	if err := s.ensureProcessRunning(); err != nil {
		return err
	}
	return s.waitReady(ctx)
}

func (s *Supervisor) Close() {
	s.mu.Lock()
	if s.stopping {
		s.mu.Unlock()
		return
	}
	s.stopping = true
	close(s.stopLoopCh)
	s.stopChildLocked()
	s.mu.Unlock()
	s.wg.Wait()
}

func (s *Supervisor) ListAccounts(ctx context.Context) ([]signer.AccountRecord, error) {
	if err := s.waitReady(ctx); err != nil {
		return nil, err
	}
	return s.bridge.ListAccounts(ctx)
}

func (s *Supervisor) hasManagedProcess() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cmd != nil
}

func (s *Supervisor) isSafeToRestartForRateLimit(ctx context.Context) bool {
	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	accounts, err := s.bridge.ListAccounts(checkCtx)
	if err != nil {
		return false
	}
	for _, acc := range accounts {
		// backup_status 5..99 correspond to transferring / parsing / finalizing
		if acc.BackupStatus >= 5 && acc.BackupStatus <= 99 {
			return false
		}
	}
	return true
}

func (s *Supervisor) StartLogin(ctx context.Context, req signer.LoginStartRequest) (*signer.LoginTicket, error) {
	if err := s.waitReady(ctx); err != nil {
		return nil, err
	}
	ticket, err := s.bridge.StartLogin(ctx, req)
	if err != nil || ticket == nil {
		return ticket, err
	}
	// Automatically wipe WxBackup's local in-memory 1104 rate-limit lock (when no upstream WeChat freq_qr_time > 0)
	// by restarting the supervised WxBackup child process in-place whenever no active backup transfer/parse is running.
	if ticket.Code == 1104 && ticket.FreqQRTime <= 0 && s.hasManagedProcess() && s.isSafeToRestartForRateLimit(ctx) {
		log.Printf("[amicite-protocol] clearing WxBackup in-memory 1104 lock via fast core restart (wxid=%q)", req.WxidHint)
		rctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		rerr := s.RestartCore(rctx)
		cancel()
		if rerr == nil {
			ticket, err = s.bridge.StartLogin(ctx, req)
			if err == nil && ticket != nil && ticket.Code == 1104 && ticket.FreqQRTime <= 0 && req.WxidHint != "" {
				ticket, err = s.bridge.StartLogin(ctx, signer.LoginStartRequest{
					WxidHint:   "",
					DeviceName: req.DeviceName,
				})
			}
		} else {
			log.Printf("[amicite-protocol] warning: core restart on 1104 failed: %v", rerr)
		}
	}
	return ticket, err
}

func (s *Supervisor) PollLogin(ctx context.Context, cid string, wxidHint string) (*signer.LoginPollResult, error) {
	if err := s.waitReady(ctx); err != nil {
		return nil, err
	}
	return s.bridge.PollLogin(ctx, cid, wxidHint)
}

func (s *Supervisor) Logout(ctx context.Context, wxid string) error {
	if err := s.waitReady(ctx); err != nil {
		return err
	}
	return s.bridge.Logout(ctx, wxid)
}

func (s *Supervisor) DeleteAccount(ctx context.Context, wxid string) error {
	if err := s.waitReady(ctx); err != nil {
		return err
	}
	return s.bridge.DeleteAccount(ctx, wxid)
}
