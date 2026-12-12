import { useEffect, useState } from "react";
import { AlertTriangle, Check, Copy, Eye, EyeOff, Lock, Trash2 } from "lucide-react";
import { toast } from "sonner";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { copyTextToClipboard } from "@/lib/browser";
import { getErrorMessage } from "@/lib/utils";
import type { WxAccount } from "@/types/amicite";

interface DeleteAccountDialogProps {
  open: boolean;
  account: WxAccount | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: (info: { wxid: string; scope: "all" | "index" }) => Promise<void> | void;
}

export function DeleteAccountDialog({
  open,
  account,
  onOpenChange,
  onDeleted,
}: DeleteAccountDialogProps) {
  const [step, setStep] = useState<"scope" | "confirm">("scope");
  const [scope, setScope] = useState<"all" | "index">("all");
  const [confirmWxid, setConfirmWxid] = useState("");
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!open) {
      setStep("scope");
      setScope("all");
      setConfirmWxid("");
      setPassword("");
      setShowPwd(false);
      setCopiedId(false);
    }
  }, [open, account?.wxid]);

  if (!account) return null;

  const onlyUser = scope === "index";
  const displayName = account.nickname || account.wxid;
  const trimmedAlias = account.alias?.trim() || "";
  const confirmTarget = trimmedAlias || account.wxid;
  const trimmedConfirm = confirmWxid.trim();
  const isConfirmMatched =
    trimmedConfirm === account.wxid ||
    (Boolean(trimmedAlias) && trimmedConfirm === trimmedAlias);
  const needsPassword = Boolean(account.have_pwd);
  const isPasswordValid = !needsPassword || (password.length >= 4 && password.length <= 64);
  const canConfirmDelete = !deleting && isConfirmMatched && isPasswordValid;

  const handleCopyConfirmId = async () => {
    const ok = await copyTextToClipboard(confirmTarget);
    if (ok) {
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1500);
    } else {
      toast.error("复制失败，请手动输入");
    }
  };

  const handleDelete = async () => {
    if (!isConfirmMatched) {
      toast.error("请输入正确的微信号或账号 ID 以确认删除");
      return;
    }
    if (needsPassword && (password.length < 4 || password.length > 64)) {
      toast.error("请输入 4-64 位访问密码");
      return;
    }
    setDeleting(true);
    try {
      const res = await api.wxDel(account.wxid, {
        scope,
        confirmWxid: trimmedConfirm,
        password: needsPassword ? password : undefined,
      });
      if (res.code === 1) {
        toast.success(
          onlyUser
            ? `已清理 ${displayName} 的本地聊天索引库`
            : `已彻底删除账号 ${displayName}`
        );
        onOpenChange(false);
        await onDeleted({ wxid: account.wxid, scope });
      } else {
        toast.error(res.msg || "删除失败");
      }
    } catch (err) {
      toast.error(getErrorMessage(err, "删除失败"));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!deleting) onOpenChange(nextOpen);
      }}
    >
      <AlertDialogContent className="sm:max-w-[460px]">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-destructive">
            <Trash2 className="size-4" />
            {step === "scope" ? "选择删除范围" : "二次确认与身份校验"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {step === "scope"
              ? `正在操作账号：${displayName}（${confirmTarget}）`
              : onlyUser
              ? `即将清理账号「${displayName}」的本地聊天索引库，账号记录本身会保留。`
              : `即将彻底删除账号「${displayName}」及其全部本地备份数据。`}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {step === "scope" ? (
          <div className="space-y-3 py-1">
            <RadioGroup
              value={scope}
              onValueChange={(v) => setScope(v as "all" | "index")}
              aria-label="删除范围"
              className="grid grid-cols-1 sm:grid-cols-2 gap-2.5"
            >
              <Label
                htmlFor="delete-scope-all"
                className={`flex items-start gap-2.5 rounded-xl border p-3.5 text-left transition-colors cursor-pointer ${
                  !onlyUser
                    ? "border-destructive bg-destructive/8"
                    : "hover:bg-muted/50"
                }`}
              >
                <RadioGroupItem
                  id="delete-scope-all"
                  value="all"
                  className="mt-0.5 shrink-0"
                />
                <div className="space-y-1">
                  <p className="text-sm font-semibold leading-none">全部删除</p>
                  <p className="text-xs font-normal text-muted-foreground leading-relaxed">
                    移除账号、解绑网关并清理全部备份数据
                  </p>
                </div>
              </Label>

              <Label
                htmlFor="delete-scope-index"
                className={`flex items-start gap-2.5 rounded-xl border p-3.5 text-left transition-colors cursor-pointer ${
                  onlyUser
                    ? "border-warning bg-warning/10"
                    : "hover:bg-muted/50"
                }`}
              >
                <RadioGroupItem
                  id="delete-scope-index"
                  value="index"
                  className="mt-0.5 shrink-0"
                />
                <div className="space-y-1">
                  <p className="text-sm font-semibold leading-none">仅删索引库</p>
                  <p className="text-xs font-normal text-muted-foreground leading-relaxed">
                    保留账号，仅清理本地聊天索引库
                  </p>
                </div>
              </Label>
            </RadioGroup>

            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertTitle>不可恢复提醒</AlertTitle>
              <AlertDescription>
                删除后本地对应数据无法自动找回，请确认已完成其他位置备份。
              </AlertDescription>
            </Alert>
          </div>
        ) : (
          <div className="space-y-4 py-1">
            <div className="rounded-xl border bg-muted/40 px-3.5 py-2.5 text-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {trimmedAlias ? "当前微信号" : "当前账号 ID"}
                </span>
                <div className="flex items-center gap-1 min-w-0">
                  <code className="font-mono text-foreground font-medium truncate">
                    {confirmTarget}
                  </code>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => void handleCopyConfirmId()}
                        aria-label="复制账号标识"
                      >
                        {copiedId ? (
                          <Check className="size-3.5 text-primary" />
                        ) : (
                          <Copy className="size-3.5 text-muted-foreground" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>复制</TooltipContent>
                  </Tooltip>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">删除范围</span>
                <span
                  className={
                    onlyUser
                      ? "font-medium text-warning"
                      : "font-medium text-destructive"
                  }
                >
                  {onlyUser ? "仅删索引库（保留账号）" : "全部删除"}
                </span>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="delete-confirm-wxid">
                请输入 {confirmTarget} 确认执行
              </Label>
              <Input
                id="delete-confirm-wxid"
                value={confirmWxid}
                onChange={(e) => setConfirmWxid(e.target.value)}
                placeholder={`输入 ${confirmTarget}`}
                autoComplete="off"
                autoFocus
                disabled={deleting}
              />
            </div>

            {needsPassword && (
              <div className="space-y-2">
                <Label
                  htmlFor="delete-account-password"
                  className="flex items-center gap-1.5"
                >
                  <Lock className="size-3.5 text-primary" />
                  输入访问密码校验
                </Label>
                <div className="relative">
                  <Input
                    id="delete-account-password"
                    type={showPwd ? "text" : "password"}
                    autoComplete="off"
                    maxLength={64}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="请输入访问密码"
                    className="pr-10 tracking-widest"
                    disabled={deleting}
                  />
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => setShowPwd((v) => !v)}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        aria-label={showPwd ? "隐藏密码" : "显示密码"}
                      >
                        {showPwd ? (
                          <EyeOff className="size-4" />
                        ) : (
                          <Eye className="size-4" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {showPwd ? "隐藏密码" : "显示密码"}
                    </TooltipContent>
                  </Tooltip>
                </div>
              </div>
            )}
          </div>
        )}

        <AlertDialogFooter>
          {step === "scope" ? (
            <>
              <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                onClick={() => setStep("confirm")}
              >
                下一步：二次确认
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={deleting}
                onClick={() => setStep("scope")}
              >
                上一步
              </Button>
              <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={!canConfirmDelete}
                onClick={(e) => {
                  e.preventDefault();
                  void handleDelete();
                }}
              >
                {deleting
                  ? "正在删除..."
                  : onlyUser
                  ? "确认清理索引库"
                  : "确认全部删除"}
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
