package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"amicite-protocol/internal/bakchat"
	"amicite-protocol/internal/gateway"
	"amicite-protocol/internal/signer"
	"amicite-protocol/internal/wxsupervisor"
	"amicite-protocol/internal/xwechat"
)

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func main() {
	httpAddr := flag.String("addr", envOrDefault("AMICITE_PROTO_ADDR", ":20367"), "HTTP control gateway listen address")
	mode := flag.String("mode", envOrDefault("AMICITE_PROTO_MODE", "auto"), "Signer mode: auto | wxbackup-supervisor | xwechat | upstream | headless-ipc | mock")
	wxbackupBin := flag.String("wxbackup-bin", envOrDefault("AMICITE_WXBACKUP_BIN", "/var/apps/WxBackup/var/WxBackup"), "Standalone NAS Mac-protocol core binary path")
	wxbackupDir := flag.String("wxbackup-dir", envOrDefault("AMICITE_WXBACKUP_DIR", "/var/apps/WxBackup/var"), "Working directory for standalone NAS protocol core")
	wxbackupURL := flag.String("wxbackup-url", envOrDefault("AMICITE_WXBACKUP_URL", "http://127.0.0.1:20365"), "Internal loopback URL of supervised protocol core")
	wechatBin := flag.String("wechat-bin", envOrDefault("AMICITE_WECHAT_BIN", "/usr/bin/wechat"), "Linux WeChat binary path for xwechat mode")
	bakchatTCP := flag.String("bakchat-tcp", envOrDefault("AMICITE_BAKCHAT_TCP", ":8011"), "Native BakChat v3.5 LAN TCP listen address (empty to disable)")
	bakchatUDP := flag.String("bakchat-udp", envOrDefault("AMICITE_BAKCHAT_UDP", ":24011"), "Native BakChat v3.5 LAN UDP discovery address (empty to disable)")
	dataDir := flag.String("data-dir", envOrDefault("AMICITE_PROTO_DATA", "./data"), "Storage root for protocol state and journals")
	headlessIPC := flag.String("headless-ipc", envOrDefault("AMICITE_HEADLESS_IPC_URL", ""), "External headless IPC signer URL")
	upstreamURL := flag.String("upstream", envOrDefault("AMICITE_UPSTREAM_SIGNER_URL", ""), "Optional upstream signer URL")
	defaultDevice := flag.String("default-device", envOrDefault("WX_DEVICE_NAME", "Amicite NAS"), "Default standalone NAS device name for QR prewarming")
	autoPrewarm := flag.Bool("prewarm", os.Getenv("AMICITE_PREWARM_QR") == "1", "Automatically prewarm a QR login ticket on idle startup")
	flag.Parse()

	// Standalone NAS supervisor mode: supervised core binds 8015/8011/9014/24011 directly.
	useWxSupervisor := *mode == "wxbackup-supervisor" ||
		(*mode == "auto" && *headlessIPC == "" && *upstreamURL == "" && fileExists(*wxbackupBin))

	effBakTCP := *bakchatTCP
	effBakUDP := *bakchatUDP
	if useWxSupervisor || *mode == "upstream" || (*mode == "auto" && *upstreamURL != "") {
		effBakTCP = ""
		effBakUDP = ""
	}

	var engine *bakchat.Engine
	if effBakTCP != "" || effBakUDP != "" {
		engine = bakchat.NewEngine(*dataDir)
		if err := engine.Start(effBakTCP, effBakUDP); err != nil {
			log.Fatalf("[amicite-protocol] failed to start BakChat engine: %v", err)
		}
		defer engine.Close()
	}

	var sig signer.AuthSigner
	var xhost *xwechat.Host
	var wxsup *wxsupervisor.Supervisor

	newWxSupervisor := func() *wxsupervisor.Supervisor {
		sup, err := wxsupervisor.NewSupervisor(wxsupervisor.Config{
			BinPath:     *wxbackupBin,
			WorkDir:     *wxbackupDir,
			UpstreamURL: *wxbackupURL,
			KeepSvcTxt:  os.Getenv("AMICITE_KEEP_SVC_TXT") == "1",
		})
		if err != nil {
			log.Fatalf("[amicite-protocol] failed to initialize NAS protocol supervisor: %v", err)
		}
		return sup
	}

	switch *mode {
	case "wxbackup-supervisor":
		wxsup = newWxSupervisor()
		sig = wxsup
	case "xwechat":
		xhost = xwechat.NewHost(xwechat.HostConfig{
			DataDir:   filepath.Join(*dataDir, "xwechat"),
			WeChatBin: *wechatBin,
		})
		sig = xhost
	case "headless-ipc":
		sig = signer.NewHeadlessWeChat4Signer(*headlessIPC)
	case "upstream":
		sig = signer.NewUpstreamBridgeSigner("upstream-bridge", *upstreamURL)
	case "mock":
		sig = signer.NewMemoryMockSigner()
	default:
		switch {
		case *headlessIPC != "":
			sig = signer.NewHeadlessWeChat4Signer(*headlessIPC)
		case *upstreamURL != "":
			sig = signer.NewUpstreamBridgeSigner("upstream-bridge", *upstreamURL)
		case fileExists(*wxbackupBin):
			wxsup = newWxSupervisor()
			sig = wxsup
		case fileExists(*wechatBin):
			xhost = xwechat.NewHost(xwechat.HostConfig{
				DataDir:   filepath.Join(*dataDir, "xwechat"),
				WeChatBin: *wechatBin,
			})
			sig = xhost
		default:
			sig = signer.NewMemoryMockSigner()
		}
	}
	if wxsup != nil {
		defer wxsup.Close()
	}
	if xhost != nil {
		defer xhost.Close()
	}

	gw := gateway.NewServer(sig, engine, gateway.GatewayOptions{
		DefaultDeviceName: *defaultDevice,
		SyncInterval:      8 * time.Second,
		EnableAutoPrewarm: *autoPrewarm,
	})
	defer gw.Close()

	httpSrv := &http.Server{
		Addr:              *httpAddr,
		Handler:           gw.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	tcpInfo := ""
	udpInfo := ""
	if engine != nil {
		tcpInfo = engine.TCPAddr()
		udpInfo = engine.UDPAddr()
	}

	go func() {
		fmt.Printf("[amicite-protocol] control=%s bakchat_tcp=%s bakchat_udp=%s signer=%s\n",
			*httpAddr, tcpInfo, udpInfo, sig.Name())
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[amicite-protocol] HTTP server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
}
