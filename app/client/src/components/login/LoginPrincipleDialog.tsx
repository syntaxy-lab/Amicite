import { HardDrive, Server, ShieldCheck, Smartphone } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const LOGIN_PRINCIPLE_ACK_KEY = "amicite:login_principle_ack:v1";

interface LoginPrincipleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAcknowledge?: () => void;
}

const PRINCIPLE_ITEMS = [
  {
    icon: Server,
    title: "NAS 独立虚拟终端（与你个人电脑本机微信完全隔离）",
    desc: "兰言在你的 NAS 或服务器容器内模拟运行一台完全独立的桌面微信备份终端（如 FNOS / Amicite NAS），不读取、不依赖也不会触碰你个人电脑上的任何微信客户端或本地文件；首次通过验证后，独立设备指纹持久化在 NAS 数据目录中，后续重连免重复验证。",
  },
  {
    icon: Smartphone,
    title: "网页扫码 + 局域网无线备份到 NAS",
    desc: "备份完成后无需让 NAS 长期挤占你日常电脑微信在线状态；每次需要增量备份时，只需让手机与 NAS 处于同一局域网（并在手机系统设置中允许微信访问本地网络），在手机微信「我 → 设置 → 通用 → 聊天记录迁移与备份 → 备份与恢复」选择「备份聊天记录至电脑」指向 NAS 即可增量归档。",
  },
  {
    icon: HardDrive,
    title: "100% NAS 私有存储主权",
    desc: "所有聊天记录、全文检索索引与图片语音视频均 100% 存储在你的 NAS 硬盘中，不经过任何第三方云端；多用户或家庭成员均可通过浏览器独立扫码归档各自的聊天记录。",
  },
] as const;

export function LoginPrincipleDialog({
  open,
  onOpenChange,
  onAcknowledge,
}: LoginPrincipleDialogProps) {
  const handleConfirm = () => {
    onAcknowledge?.();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-primary" />
            NAS 独立微信备份节点与安全验证说明
          </DialogTitle>
          <DialogDescription>
            兰言在 NAS 容器内运行完全独立的微信备份终端，与你个人电脑本机的微信完全隔离。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-1">
          <Alert className="border-primary/25 bg-primary/5">
            <ShieldCheck className="size-4 text-primary" />
            <AlertTitle className="text-sm font-semibold">
              为什么首次扫码会提示「新设备登录」或弹出网页滑块验证？
            </AlertTitle>
            <AlertDescription className="text-xs leading-relaxed text-muted-foreground">
              因为 NAS 容器是一台全新的独立虚拟桌面设备（并非你平时用惯的那台个人电脑），首次扫码时微信安全中心会启动标准的新设备保护流程。若网页内自动展开滑块拼图或手机端提示确认，请直接在网页内拖动滑块并在手机微信点击确认即可，这属于正常现象。
            </AlertDescription>
          </Alert>

          <div className="space-y-2.5">
            {PRINCIPLE_ITEMS.map(({ icon: Icon, title, desc }) => (
              <div
                key={title}
                className="flex items-start gap-2.5 rounded-xl border bg-muted/25 px-3.5 py-2.5"
              >
                <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 space-y-0.5">
                  <p className="text-xs font-semibold text-foreground">{title}</p>
                  <p className="text-xs leading-relaxed text-muted-foreground">{desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        <DialogFooter>
          <Button className="w-full sm:w-auto" onClick={handleConfirm}>
            我知道了，继续扫码
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
