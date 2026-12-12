import { useState } from "react";
import {
  Archive,
  Eye,
  EyeOff,
  FileArchive,
  Loader2,
  Lock,
  LogIn,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Smartphone,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { isAccountOnline } from "@/lib/api";
import type { RestoreReadinessResponse, WxAccount } from "@/types/amicite";

interface PasswordInputProps {
  id: string;
  value: string;
  onChange: (val: string) => void;
  placeholder: string;
  show: boolean;
  onToggleShow: () => void;
}

function PinPasswordInput({
  id,
  value,
  onChange,
  placeholder,
  show,
  onToggleShow,
}: PasswordInputProps) {
  return (
    <div className="relative">
      <Input
        id={id}
        type={show ? "text" : "password"}
        autoComplete="off"
        maxLength={64}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="pr-10 tracking-wider"
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onToggleShow}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            aria-label={show ? "隐藏密码" : "显示密码"}
          >
            {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{show ? "隐藏密码" : "显示密码"}</TooltipContent>
      </Tooltip>
    </div>
  );
}

interface SettingsRestoreCardProps {
  selectedAccount: WxAccount | null;
  readiness: RestoreReadinessResponse | null;
  loadingReadiness: boolean;
  onRefreshReadiness: (wxid: string) => void;
  onStartAddAccount: () => void;
  onReloginAccount: (account: WxAccount) => void;
  onStartRestore: (account: WxAccount) => void;
}

/** Card for inspecting device readiness and starting restore-to-phone workflows. */
export function SettingsRestoreCard({
  selectedAccount,
  readiness,
  loadingReadiness,
  onRefreshReadiness,
  onStartAddAccount,
  onReloginAccount,
  onStartRestore,
}: SettingsRestoreCardProps) {
  return (
    <Card className="gap-5 py-5">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="size-4 text-primary" />
          聊天记录传回手机
        </CardTitle>
        <CardDescription>
          通过本地传输驱动将已归档的聊天记录流式传回手机微信
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-3 text-xs text-muted-foreground leading-relaxed">
        {!selectedAccount ? (
          <Empty className="border bg-muted/35 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Smartphone className="size-5 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle className="text-sm">暂无账号</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" onClick={onStartAddAccount}>
                <Plus className="size-3.5" />
                扫码接入微信号
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          readiness && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/25 px-3.5 py-2.5">
              <span className="tabular-nums">
                本地存档{" "}
                <strong className="text-foreground">
                  {readiness.local_sessions_count.toLocaleString()}
                </strong>{" "}
                个会话 ·{" "}
                <strong className="text-foreground">
                  {readiness.local_messages_count.toLocaleString()}
                </strong>{" "}
                条消息
              </span>
              <div className="flex items-center gap-1.5">
                <Badge variant={readiness.bridge_configured ? "success" : "warning"}>
                  {readiness.bridge_configured ? "驱动已配置" : "驱动未连接"}
                </Badge>
                <Badge variant={readiness.account_online ? "success" : "secondary"}>
                  {readiness.account_online ? "已接入" : "未登录"}
                </Badge>
              </div>
            </div>
          )
        )}
      </CardContent>

      {selectedAccount && (
        <CardFooter className="flex-wrap justify-between gap-2 border-t [.border-t]:pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loadingReadiness}
              onClick={() => onRefreshReadiness(selectedAccount.wxid)}
            >
              <RefreshCw
                className={`size-3.5 ${loadingReadiness ? "animate-spin" : ""}`}
              />
              刷新状态
            </Button>

            {!isAccountOnline(selectedAccount) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onReloginAccount(selectedAccount)}
              >
                <LogIn className="size-3.5" />
                扫码重登
              </Button>
            )}
          </div>

          <Button type="button" onClick={() => onStartRestore(selectedAccount)}>
            <RotateCcw className="size-4" />
            选择会话并传回手机
          </Button>
        </CardFooter>
      )}
    </Card>
  );
}

interface SettingsMigrationCardProps {
  selectedAccount: WxAccount | null;
  onStartImport: () => void;
  onExportArchive: (account: WxAccount) => Promise<void> | void;
}

/** Card for exporting/importing `.tar.gz` migration bundles and `.db` databases. */
export function SettingsMigrationCard({
  selectedAccount,
  onStartImport,
  onExportArchive,
}: SettingsMigrationCardProps) {
  const [exportingArchive, setExportingArchive] = useState(false);

  return (
    <Card className="gap-5 py-5">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <FileArchive className="size-4 text-primary" />
          存储设备迁移
        </CardTitle>
        <CardDescription>
          在多台电脑或 NAS 之间迁移兰言本地备份数据
        </CardDescription>
        <CardAction>
          <Badge variant={selectedAccount ? "success" : "secondary"}>
            {selectedAccount ? "可导出 / 导入" : "仅支持导入"}
          </Badge>
        </CardAction>
      </CardHeader>

      <CardContent className="space-y-2.5 text-xs text-muted-foreground leading-relaxed">
        <p>
          • 导出迁移包（<span className="font-mono">.tar.gz</span>）：打包当前账号的聊天库与离线媒体缓存，方便更换电脑或 NAS 后完整恢复。
        </p>
        <p>
          • 导入备份：支持导入从其他电脑或 NAS 导出的 <span className="font-mono">.tar.gz</span> 迁移包，或手动拷贝的单个 <span className="font-mono">.db</span> 数据库文件。
        </p>
      </CardContent>

      <CardFooter className="flex-wrap justify-between gap-2 border-t [.border-t]:pt-4">
        <Button type="button" variant="outline" onClick={onStartImport}>
          <FileArchive className="size-4" />
          导入迁移包 / .db
        </Button>

        <Button
          type="button"
          disabled={!selectedAccount || exportingArchive}
          onClick={async () => {
            if (!selectedAccount) return;
            setExportingArchive(true);
            try {
              await Promise.resolve(onExportArchive(selectedAccount));
            } finally {
              setExportingArchive(false);
            }
          }}
        >
          {exportingArchive ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Archive className="size-4" />
          )}
          {exportingArchive ? "打包中..." : "导出当前账号迁移包"}
        </Button>
      </CardFooter>
    </Card>
  );
}

interface SettingsPasswordCardProps {
  selectedWxid: string;
  havePwd: boolean;
  oldPwd: string;
  newPwd: string;
  confirmPwd: string;
  showOld: boolean;
  showNew: boolean;
  showConfirm: boolean;
  savingPwd: boolean;
  onOldPwdChange: (v: string) => void;
  onNewPwdChange: (v: string) => void;
  onConfirmPwdChange: (v: string) => void;
  onToggleShowOld: () => void;
  onToggleShowNew: () => void;
  onToggleShowConfirm: () => void;
  onClearPwd: () => void;
  onSavePwd: () => void;
  onStartImport: () => void;
}

/** Card for managing 6–64 character access password protection per account. */
export function SettingsPasswordCard({
  selectedWxid,
  havePwd,
  oldPwd,
  newPwd,
  confirmPwd,
  showOld,
  showNew,
  showConfirm,
  savingPwd,
  onOldPwdChange,
  onNewPwdChange,
  onConfirmPwdChange,
  onToggleShowOld,
  onToggleShowNew,
  onToggleShowConfirm,
  onClearPwd,
  onSavePwd,
  onStartImport,
}: SettingsPasswordCardProps) {
  return (
    <Card className="gap-5 py-5">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Lock className="size-4 text-primary" />
          访问密码
        </CardTitle>
        <CardDescription>6–64 位访问密码保护（支持字母、数字与符号，scrypt 高强度加密存储）</CardDescription>
        <CardAction>
          <Badge variant={havePwd ? "success" : "secondary"}>
            {havePwd ? "已开启" : "未设置"}
          </Badge>
        </CardAction>
      </CardHeader>

      <CardContent className="space-y-4">
        {!selectedWxid ? (
          <Empty className="border bg-muted/35 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ShieldAlert className="size-5 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle className="text-sm">暂无可配置账号</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" onClick={onStartImport}>
                <FileArchive className="size-3.5" />
                导入备份
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="space-y-3">
            {havePwd && (
              <div className="space-y-1.5">
                <Label htmlFor="settings-old-pwd" className="text-xs text-muted-foreground">
                  原密码
                </Label>
                <PinPasswordInput
                  id="settings-old-pwd"
                  value={oldPwd}
                  onChange={onOldPwdChange}
                  placeholder="输入当前密码"
                  show={showOld}
                  onToggleShow={onToggleShowOld}
                />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="settings-new-pwd" className="text-xs text-muted-foreground">
                  {havePwd ? "新密码" : "设置密码"}
                </Label>
                <PinPasswordInput
                  id="settings-new-pwd"
                  value={newPwd}
                  onChange={onNewPwdChange}
                  placeholder="6-64 位字符"
                  show={showNew}
                  onToggleShow={onToggleShowNew}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="settings-confirm-pwd" className="text-xs text-muted-foreground">
                  确认密码
                </Label>
                <PinPasswordInput
                  id="settings-confirm-pwd"
                  value={confirmPwd}
                  onChange={onConfirmPwdChange}
                  placeholder="再次输入"
                  show={showConfirm}
                  onToggleShow={onToggleShowConfirm}
                />
              </div>
            </div>
          </div>
        )}
      </CardContent>

      {selectedWxid && (
        <CardFooter className="justify-between gap-2 border-t [.border-t]:pt-4">
          {havePwd ? (
            <Button
              type="button"
              variant="outline"
              disabled={savingPwd}
              className="text-destructive hover:text-destructive"
              onClick={onClearPwd}
            >
              关闭密码保护
            </Button>
          ) : (
            <span />
          )}

          <Button
            disabled={savingPwd || (!newPwd && !confirmPwd)}
            onClick={onSavePwd}
          >
            <Lock className="size-4" />
            {savingPwd
              ? "保存中..."
              : havePwd
              ? "更新密码"
              : "开启密码保护"}
          </Button>
        </CardFooter>
      )}
    </Card>
  );
}
