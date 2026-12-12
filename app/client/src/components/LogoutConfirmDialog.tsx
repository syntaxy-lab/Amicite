import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { WxAccount } from "@/types/amicite";

interface LogoutConfirmDialogProps {
  account: WxAccount | null;
  onOpenChange: (open: boolean) => void;
  onConfirmLogout: (account: WxAccount) => Promise<void> | void;
}

/**
 * 退出当前微信账号前的二次确认弹窗。
 */
export function LogoutConfirmDialog({
  account,
  onOpenChange,
  onConfirmLogout,
}: LogoutConfirmDialogProps) {
  const [loggingOut, setLoggingOut] = useState(false);

  const handleConfirm = async () => {
    if (!account || loggingOut) return;
    setLoggingOut(true);
    try {
      await onConfirmLogout(account);
      onOpenChange(false);
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <AlertDialog
      open={Boolean(account)}
      onOpenChange={(open) => {
        if (!open && !loggingOut) {
          onOpenChange(false);
        }
      }}
    >
      <AlertDialogContent className="sm:max-w-[420px]">
        <AlertDialogHeader>
          <AlertDialogTitle>确认退出登录？</AlertDialogTitle>
          <AlertDialogDescription>
            退出账号「{account?.nickname || account?.wxid}」后将断开微信在线连接，并自动停止进行中的备份或回传任务。已归档的本地聊天记录与备份数据会完整保留，可随时离线查阅或重新扫码登录。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={loggingOut}>取消</AlertDialogCancel>
          <AlertDialogAction
            disabled={loggingOut}
            onClick={(e) => {
              e.preventDefault();
              void handleConfirm();
            }}
          >
            {loggingOut ? "正在退出..." : "确认退出"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
