import { useEffect, useState } from "react";
import { Eye, EyeOff, Lock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api } from "@/lib/api";

interface PasswordDialogProps {
  open: boolean;
  wxid: string;
  nickname?: string;
  onOpenChange: (open: boolean) => void;
  onVerified: () => void;
}

export function PasswordDialog({
  open,
  wxid,
  nickname,
  onOpenChange,
  onVerified,
}: PasswordDialogProps) {
  const [pwd, setPwd] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      setPwd("");
      setShowPwd(false);
    }
  }, [open, wxid]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pwd.length < 4 || pwd.length > 64) {
      toast.error("请输入 4-64 位访问密码");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.validPwd(wxid, pwd);
      if (res.code === 1 && res.isok) {
        setPwd("");
        onOpenChange(false);
        onVerified();
      } else {
        toast.error("密码错误，请重新输入！");
      }
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : "验证失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[380px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Lock className="size-4 text-primary" />
            输入访问密码
          </DialogTitle>
          <DialogDescription>
            正在访问受保护账号：{nickname || wxid}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="relative">
            <Label htmlFor="account-access-pwd" className="sr-only">
              访问密码
            </Label>
            <Input
              id="account-access-pwd"
              type={showPwd ? "text" : "password"}
              autoComplete="off"
              maxLength={64}
              value={pwd}
              onChange={(e) => setPwd(e.target.value)}
              placeholder="请输入访问密码"
              className="pr-10 tracking-widest"
              autoFocus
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
                  {showPwd ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{showPwd ? "隐藏密码" : "显示密码"}</TooltipContent>
            </Tooltip>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button type="submit" disabled={submitting || pwd.length < 4}>
              {submitting ? "验证中..." : "确定"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
