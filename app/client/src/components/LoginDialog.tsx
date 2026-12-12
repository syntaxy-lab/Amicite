import { FileArchive, QrCode, RefreshCw } from "lucide-react";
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

export function LoginDialog({
  open,
  target,
  deviceName,
  onOpenChange,
  onSuccess,
  onDeviceNameChange,
  onRequestImport,
}: LoginDialogProps) {
  const {
    state,
    qrSrc,
    resolvedDeviceName,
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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={state === "captcha_required" ? "sm:max-w-[520px]" : "sm:max-w-[460px]"}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <QrCode className="size-4 text-primary" />
            {target ? `重新登录 · ${target.nickname || target.wxid}` : "扫码接入微信号"}
          </DialogTitle>
          <DialogDescription>
            {target
              ? "当前账号已离线或退出登录，重新扫码后即可恢复备份与传回手机能力。"
              : "使用手机微信扫一扫完成账号授权接入，本地已有记录自动关联。"}
          </DialogDescription>
        </DialogHeader>

        <LoginStatusContent
          target={target}
          state={state}
          qrSrc={qrSrc}
          resolvedDeviceName={resolvedDeviceName}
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
  );
}
