import {
  AlertCircle,
  CheckCircle2,
  Laptop,
  Loader2,
  ShieldAlert,
  Smartphone,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import type { LoginQrState } from "@/types/amicite";
import { CaptchaScreencast } from "./CaptchaScreencast";
import type { LoginModalTarget } from "./loginTypes";

interface LoginStatusContentProps {
  target: LoginModalTarget | null;
  state: LoginQrState;
  qrSrc: string;
  pushLogin?: boolean;
  resolvedDeviceName: string;
  deviceResolvedOnce?: boolean;
  statusMsg: string;
  bridgeMissing: boolean;
  scannedProfile: { nickname?: string; head?: string } | null;
  loading: boolean;
  expiresAt: number;
  rateLimited: boolean;
  isTerminalRetryable: boolean;
  refreshRemainingSec: number;
  qrExpiryRemainingSec: number;
}

export function LoginStatusContent({
  target,
  state,
  qrSrc,
  pushLogin = false,
  resolvedDeviceName,
  deviceResolvedOnce = true,
  statusMsg,
  bridgeMissing,
  scannedProfile,
  loading,
  expiresAt,
  rateLimited,
  isTerminalRetryable,
  refreshRemainingSec,
  qrExpiryRemainingSec,
}: LoginStatusContentProps) {
  return (
    <div className="flex flex-col items-center gap-4 py-2">
      <div className="flex items-center justify-between gap-2 w-full rounded-xl border bg-muted/25 px-3.5 py-2 text-xs">
        <span className="flex items-center gap-1.5 text-muted-foreground shrink-0">
          <Laptop className="size-3.5" />
          登录设备名称
        </span>
        {resolvedDeviceName ? (
          <Badge variant="secondary" className="max-w-[230px] font-normal">
            <span className="truncate">{resolvedDeviceName}</span>
          </Badge>
        ) : !deviceResolvedOnce || loading ? (
          <span className="text-muted-foreground">正在读取设备名称...</span>
        ) : (
          <span className="text-muted-foreground">未配置自定义设备名（可在系统设置中修改）</span>
        )}
      </div>

      {target && (
        <div className="flex items-center gap-2.5 rounded-xl border bg-muted/30 px-3.5 py-2 w-full">
          <Avatar className="size-8 rounded-lg border shrink-0">
            <AvatarImage src={scannedProfile?.head || target.head} />
            <AvatarFallback className="rounded-lg text-xs">
              {(target.nickname || "微").slice(0, 1)}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold truncate">
              {scannedProfile?.nickname || target.nickname || target.wxid}
            </p>
            <p className="text-[11px] text-muted-foreground font-mono truncate">
              {target.wxid}
            </p>
          </div>
          <Badge variant="warning">待重登</Badge>
        </div>
      )}

      {bridgeMissing ? (
        <Alert variant="warning" className="w-full">
          <AlertCircle className="size-4" />
          <AlertTitle>微信协议网关尚未就绪</AlertTitle>
          <AlertDescription className="space-y-2 text-xs leading-relaxed">
            <p>{statusMsg}</p>
            <p className="text-muted-foreground">
              使用 <span className="font-mono text-foreground">make run</span> 或{" "}
              <span className="font-mono text-foreground">docker compose up -d</span>{" "}
              启动服务时，内置协议网关会自动带出并连通；请确认服务已启动后点击「重新检测」，或先导入{" "}
              <span className="font-mono text-foreground">.tar.gz / .db</span>{" "}
              离线备份包浏览记录。
            </p>
          </AlertDescription>
        </Alert>
      ) : state === "captcha_required" ? (
        <div className="w-full space-y-3">
          <Alert variant="warning" className="w-full">
            <ShieldAlert className="size-4" />
            <AlertTitle>需要完成安全验证</AlertTitle>
            <AlertDescription className="text-xs leading-relaxed">
              {statusMsg || "请直接在下方实时投屏画面中拖动滑块完成验证，通过后将自动完成登录。"}
            </AlertDescription>
          </Alert>
          <CaptchaScreencast viewerWsPath="/api/wx/captcha/ws" />
        </div>
      ) : state === "confirming" ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border bg-muted/25 px-6 py-8 w-full text-center">
          <Loader2 className="size-8 animate-spin text-primary" />
          <div className="space-y-1">
            <p className="text-sm font-semibold">正在确认登录结果</p>
            <p className="text-xs text-muted-foreground">{statusMsg}</p>
          </div>
        </div>
      ) : state === "lan_verify" ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border bg-muted/25 px-6 py-8 w-full text-center">
          <div className="flex size-14 items-center justify-center rounded-full bg-info/15 text-info">
            <Smartphone className="size-7" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold">请在手机微信上点击「开始验证」</p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {statusMsg || "微信需要确认手机与当前设备处于同一局域网，请在手机端完成确认。"}
            </p>
          </div>
        </div>
      ) : state === "scanned" ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border bg-muted/25 px-6 py-8 w-full text-center">
          <div className="flex size-14 items-center justify-center rounded-full bg-success/15 text-success">
            <Smartphone className="size-7" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold">
              {pushLogin ? "请在手机微信确认登录" : "扫码成功，请在手机端确认"}
            </p>
            <p className="text-xs text-muted-foreground">{statusMsg}</p>
          </div>
        </div>
      ) : state === "confirmed" || state === "already_online" ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border bg-success/10 px-6 py-8 w-full text-center">
          <CheckCircle2 className="size-10 text-success" />
          <p className="text-sm font-semibold">{statusMsg}</p>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 w-full">
          {rateLimited && !qrSrc ? (
            <Alert variant="warning" className="w-full">
              <AlertCircle className="size-4" />
              <AlertTitle>请求二维码过于频繁</AlertTitle>
              <AlertDescription className="text-xs leading-relaxed tabular-nums">
                {refreshRemainingSec > 0
                  ? `微信触发安全频控，请在 ${refreshRemainingSec} 秒冷却倒计时结束后再重新获取二维码。`
                  : "最短刷新冷却已结束，请点击下方「刷新二维码」重新获取。"}
              </AlertDescription>
            </Alert>
          ) : state === "error" && !qrSrc && !loading ? (
            <Alert variant="destructive" className="w-full">
              <AlertCircle className="size-4" />
              <AlertTitle>登录未能完成</AlertTitle>
              <AlertDescription className="text-xs leading-relaxed">
                {statusMsg}
              </AlertDescription>
            </Alert>
          ) : (
            <div className="relative flex size-56 items-center justify-center rounded-2xl border border-neutral-200 bg-white p-2.5 shadow-xs">
              {loading || state === "init" ? (
                <Loader2 className="size-7 animate-spin text-primary" />
              ) : qrSrc ? (
                <img
                  src={qrSrc}
                  alt="微信登录二维码"
                  draggable={false}
                  className={`size-full bg-white object-contain select-none [image-rendering:pixelated] transition-opacity ${
                    isTerminalRetryable ? "opacity-25" : "opacity-100"
                  }`}
                />
              ) : (
                <div className="flex flex-col items-center gap-2 text-muted-foreground text-xs text-center px-3">
                  <AlertCircle className="size-6 text-destructive" />
                  <span>二维码加载失败</span>
                </div>
              )}
            </div>
          )}

          {!(state === "error" && !qrSrc && !loading) && (
            <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground text-center">
              {state === "qr_ready" && (
                <Badge variant="info" className="text-[11px]">
                  等待扫码
                </Badge>
              )}
              <span>{statusMsg}</span>
            </div>
          )}

          {qrSrc && state === "qr_ready" && (expiresAt > 0 || refreshRemainingSec > 0) && (
            <p className="text-[11px] text-muted-foreground tabular-nums text-center">
              {expiresAt > 0 ? `二维码有效剩余 ${qrExpiryRemainingSec} 秒` : ""}
              {expiresAt > 0 && refreshRemainingSec > 0 ? " · " : ""}
              {refreshRemainingSec > 0
                ? `最短刷新冷却 ${refreshRemainingSec} 秒`
                : "· 已可手动刷新"}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
