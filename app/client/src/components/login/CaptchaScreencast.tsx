import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";

interface FrameMessagePayload {
  type?: string;
  data?: string;
  message?: string;
  metadata?: {
    deviceWidth?: number;
    deviceHeight?: number;
  };
}

export function CaptchaScreencast({ viewerWsPath }: { viewerWsPath: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const draggingRef = useRef(false);
  const dimsRef = useRef({ width: 420, height: 500 });
  const [dims, setDims] = useState({ width: 420, height: 500 });
  const [wsConnected, setWsConnected] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [screenNotice, setScreenNotice] = useState("");
  const [reconnectSeq, setReconnectSeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | null = null;
    let statusTimer: number | null = null;
    let activeWs: WebSocket | null = null;

    const cleanupWs = () => {
      draggingRef.current = false;
      if (activeWs) {
        try {
          activeWs.close();
        } catch {
          // ignore close error
        }
        activeWs = null;
      }
      wsRef.current = null;
      setWsConnected(false);
    };

    const connect = () => {
      if (cancelled) return;
      if (activeWs && (activeWs.readyState === WebSocket.CONNECTING || activeWs.readyState === WebSocket.OPEN)) {
        return;
      }
      cleanupWs();

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsPath = viewerWsPath.startsWith("/") ? viewerWsPath : `/${viewerWsPath}`;
      const ws = new WebSocket(`${proto}//${window.location.host}${wsPath}`);
      activeWs = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        setScreenNotice("");
        setWsConnected(true);
      };

      ws.onmessage = (evt) => {
        if (cancelled || typeof evt.data !== "string") return;
        try {
          const parsed = JSON.parse(evt.data) as FrameMessagePayload;
          if (parsed.type === "error") {
            setScreenNotice(
              parsed.message === "not running"
                ? "协议端验证窗口正在启动或已关闭，等待就绪..."
                : parsed.message || "验证投屏通道未就绪"
            );
            return;
          }
          if (parsed.type !== "frame" || !parsed.data) return;

          setScreenNotice("");
          const w = Number(parsed.metadata?.deviceWidth || dimsRef.current.width) || 420;
          const h = Number(parsed.metadata?.deviceHeight || dimsRef.current.height) || 500;
          if (w !== dimsRef.current.width || h !== dimsRef.current.height) {
            dimsRef.current = { width: w, height: h };
            setDims({ width: w, height: h });
          }

          const img = new Image();
          img.onload = () => {
            if (cancelled) return;
            const canvas = canvasRef.current;
            if (!canvas) return;
            if (canvas.width !== dimsRef.current.width || canvas.height !== dimsRef.current.height) {
              canvas.width = dimsRef.current.width;
              canvas.height = dimsRef.current.height;
            }
            const ctx = canvas.getContext("2d");
            if (!ctx) return;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            setHasFrame(true);
          };
          img.src = `data:image/jpeg;base64,${parsed.data}`;
        } catch {
          // ignore malformed frame payload
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        activeWs = null;
        wsRef.current = null;
        setWsConnected(false);
        retryTimer = window.setTimeout(() => {
          void ensureRunningAndConnect();
        }, 1200);
      };

      ws.onerror = () => {
        if (!cancelled) {
          setWsConnected(false);
        }
      };
    };

    const ensureRunningAndConnect = async () => {
      if (cancelled) return;
      try {
        const st = await api.getCaptchaStatus();
        if (cancelled) return;
        if (st.running) {
          setScreenNotice("");
          connect();
          return;
        }
        setScreenNotice("正在启动协议端验证窗口，请稍候...");
      } catch {
        if (!cancelled) setScreenNotice("正在等待协议端验证服务响应...");
      }
      if (!cancelled) {
        statusTimer = window.setTimeout(ensureRunningAndConnect, 1000);
      }
    };

    void ensureRunningAndConnect();

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (statusTimer !== null) window.clearTimeout(statusTimer);
      cleanupWs();
    };
  }, [viewerWsPath, reconnectSeq]);

  const sendMouse = (
    eventName: "mouseMoved" | "mousePressed" | "mouseReleased",
    clientX: number,
    clientY: number,
    clickCount: number
  ) => {
    const ws = wsRef.current;
    const canvas = canvasRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scaleX = dimsRef.current.width / rect.width;
    const scaleY = dimsRef.current.height / rect.height;
    ws.send(
      JSON.stringify({
        type: "mouse",
        event: eventName,
        x: (clientX - rect.left) * scaleX,
        y: (clientY - rect.top) * scaleY,
        button: "left",
        clickCount,
      })
    );
  };

  const handlePointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    sendMouse("mouseMoved", e.clientX, e.clientY, 0);
    sendMouse("mousePressed", e.clientX, e.clientY, 1);
  };

  const handlePointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!draggingRef.current) return;
    e.preventDefault();
    sendMouse("mouseMoved", e.clientX, e.clientY, 0);
  };

  const handlePointerEnd = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    sendMouse("mouseReleased", e.clientX, e.clientY, 1);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "key", event: "keyDown", key: e.key }));
  };

  const handleKeyUp = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "key", event: "keyUp", key: e.key }));
  };

  return (
    <div className="w-full space-y-2.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <Badge variant={hasFrame ? "success" : wsConnected ? "info" : "warning"}>
          {hasFrame ? "实时投屏已就绪" : wsConnected ? "等待验证画面输出..." : "正在连接验证投屏..."}
        </Badge>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            setHasFrame(false);
            setReconnectSeq((v) => v + 1);
          }}
        >
          <RefreshCw className="size-3" />
          重连画面
        </Button>
      </div>

      <div className="relative flex w-full min-h-[340px] items-center justify-center overflow-hidden rounded-xl border bg-background">
        <canvas
          ref={canvasRef}
          width={dims.width}
          height={dims.height}
          tabIndex={0}
          aria-label="安全验证实时交互投屏画面"
          style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
          className="block w-full max-w-[380px] h-auto cursor-grab active:cursor-grabbing touch-none select-none outline-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
        />

        {!hasFrame && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/80 px-4 text-center text-xs text-muted-foreground">
            <Loader2 className="size-6 animate-spin text-primary" />
            <span>
              {screenNotice || "正在从协议端加载安全验证界面，请在画面出现后直接拖动滑块..."}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
