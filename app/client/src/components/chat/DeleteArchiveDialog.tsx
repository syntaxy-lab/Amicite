import { AlertTriangle, Trash2 } from "lucide-react";
import { RichMessageText } from "@/components/RichMessageText";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { formatBytes, formatUnixTime } from "@/lib/api";
import { getMessageSenderName, getSessionDisplayName } from "@/lib/utils";
import type { DeleteConfirmTarget } from "./chatTypes";

interface DeleteArchiveDialogProps {
  target: DeleteConfirmTarget | null;
  deleting: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteArchiveDialog({
  target,
  deleting,
  onClose,
  onConfirm,
}: DeleteArchiveDialogProps) {
  return (
    <AlertDialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open && !deleting) onClose();
      }}
    >
      <AlertDialogContent className="sm:max-w-[440px]">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-destructive">
            <Trash2 className="size-4" />
            {target?.kind === "session" ? "确认删除会话归档" : "确认删除归档消息"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {target?.kind === "session"
              ? `正在操作会话：${getSessionDisplayName(target.session)}`
              : target?.kind === "message"
              ? `来自 ${getMessageSenderName(target.message)} · ${formatUnixTime(
                  target.message.create_time
                )}`
              : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="space-y-3 py-1">
          {target?.kind === "session" ? (
            <div className="rounded-xl border bg-muted/35 p-3 text-xs space-y-1">
              <p className="font-medium text-foreground">
                {target.session.remark || target.session.nickname || target.session.wxid}
              </p>
              <p className="text-muted-foreground tabular-nums">
                共 {target.session.total ?? 0} 条已归档消息
                {target.session.size_bytes
                  ? ` · ${formatBytes(target.session.size_bytes)}`
                  : ""}
              </p>
            </div>
          ) : target?.kind === "message" ? (
            <div className="rounded-xl border bg-muted/35 p-3 text-xs text-foreground leading-relaxed line-clamp-3 break-words">
              <RichMessageText text={target.message.content} compact />
            </div>
          ) : null}

          <Alert variant="destructive">
            <AlertTriangle className="size-4" />
            <AlertTitle>不可恢复提醒</AlertTitle>
            <AlertDescription>
              {target?.kind === "session"
                ? "删除后该会话在本地备份中的所有消息与索引将被永久移除，无法自动恢复。"
                : "删除后该条消息将从本地备份归档中永久移除，无法撤销。"}
            </AlertDescription>
          </Alert>
        </div>

        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleting}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {deleting ? "正在删除..." : "确认删除"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
