import { useEffect, useState } from "react";
import { FileArchive, QrCode, RefreshCw, ShieldCheck } from "lucide-react";
import {
  LOGIN_PRINCIPLE_ACK_KEY,
  LoginPrincipleDialog,
} from "@/components/login/LoginPrincipleDialog";
import { LoginStatusContent } from "@/components/login/LoginStatusContent";
import type { LoginDialogProps, LoginModalTarget } from "@/components/login/loginTypes";
import { useQrLoginSession } from "@/components/login/useQrLoginSession";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export type { LoginModalTarget };

function readPrincipleAck(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(LOGIN_PRINCIPLE_ACK_KEY) === "1";
  } catch {
    return false;
  }
}

function writePrincipleAck(): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LOGIN_PRINCIPLE_ACK_KEY, "1");
    }
  } catch {
    // 忽略无痕模式或受限环境写入失败
  }
}

export function LoginDialog({
  open,
  target,
  deviceName,
  onOpenChange,
  onSuccess,
  onDeviceNameChange,
  onRequestImport,
}: LoginDialogProps) {
  const [principleOpen, setPrincipleOpen] = useState(false);

  useEffect(() => {
    if (open && !target && !readPrincipleAck()) {
      setPrincipleOpen(true);
    }
    if (!open) {
      setPrincipleOpen(false);
    }
  }, [open, target]);

  const handlePrincipleOpenChange = (nextOpen: boolean) => {
    setPrincipleOpen(nextOpen);
    if (!nextOpen) {
      writePrincipleAck();
    }
  };

  const {
    state,
    qrSrc,
    pushLogin,
    resolvedDeviceName,
    deviceResolvedOnce,
    statusMsg,
    bridgeMissing,
    scannedProfile,
    loading,
    expiresAt,
    rateLimited,
    isTerminalRetryable,
    refreshRemainingSec,
    qrExpiryRemainingSec,
    fetchQrSession,
  } = useQrLoginSession({
    open,
    target,
    deviceName,
    onOpenChange,
    onSuccess,
    onDeviceNameChange,
  });

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className={state === "captcha_required" ? "sm:max-w-[520px]" : "sm:max-w-[460px]"}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <QrCode className="size-4 text-primary" />
              {target ? `重新登录 · ${target.nickname || target.wxid}` : "扫码接入微信号"}
            </DialogTitle>
            <DialogDescription>
              {target
                ? pushLogin
                  ? "已向该账号绑定的手机微信发起免扫码登录确认，确认后即可恢复备份与传回手机能力。"
                  : "当前账号已离线或退出登录，重新扫码或确认后即可恢复备份与传回手机能力。"
                : "使用手机微信扫一扫完成账号授权接入，本地已有记录自动关联。"}
            </DialogDescription>
          </DialogHeader>

          <button
            type="button"
            onClick={() => setPrincipleOpen(true)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-primary/20 bg-primary/5 px-3.5 py-2 text-left text-xs text-foreground transition-colors hover:bg-primary/10"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <ShieldCheck className="size-3.5 shrink-0 text-primary" />
              <span className="truncate">首次扫码可能提示登录/实名验证，这是正常的</span>
            </span>
            <span className="shrink-0 font-medium text-primary">查看说明</span>
          </button>

          <LoginStatusContent
            target={target}
            state={state}
            qrSrc={qrSrc}
            pushLogin={pushLogin}
            resolvedDeviceName={resolvedDeviceName}
            deviceResolvedOnce={deviceResolvedOnce}
            statusMsg={statusMsg}
            bridgeMissing={bridgeMissing}
            scannedProfile={scannedProfile}
            loading={loading}
            expiresAt={expiresAt}
            rateLimited={rateLimited}
            isTerminalRetryable={isTerminalRetryable}
            refreshRemainingSec={refreshRemainingSec}
            qrExpiryRemainingSec={qrExpiryRemainingSec}
          />

          <DialogFooter className="flex-wrap gap-2 sm:justify-between">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              关闭
            </Button>

            <div className="flex items-center gap-2">
              {bridgeMissing && onRequestImport && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    onOpenChange(false);
                    onRequestImport();
                  }}
                >
                  <FileArchive className="size-4" />
                  导入离线备份
                </Button>
              )}

              <Button
                disabled={loading || (!bridgeMissing && refreshRemainingSec > 0)}
                onClick={() => void fetchQrSession(true)}
                variant={isTerminalRetryable || bridgeMissing ? "default" : "outline"}
              >
                <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
                {bridgeMissing
                  ? "重新检测驱动"
                  : refreshRemainingSec > 0
                  ? `刷新二维码 (${refreshRemainingSec}s)`
                  : "刷新二维码"}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <LoginPrincipleDialog
        open={principleOpen}
        onOpenChange={handlePrincipleOpenChange}
        onAcknowledge={writePrincipleAck}
      />
    </>
  );
}
