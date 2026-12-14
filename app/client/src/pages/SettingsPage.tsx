import { useCallback, useEffect, useState } from "react";
import {
  FolderOpen,
  HardDrive,
  Laptop,
  RotateCcw,
  Save,
} from "lucide-react";
import { toast } from "sonner";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { StorageCacheBanner } from "@/components/StorageCacheBanner";
import {
  SettingsMigrationCard,
  SettingsPasswordCard,
  SettingsRestoreCard,
} from "@/components/settings/SettingsAccountCards";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api, extractRestoreReadiness, isAccountOnline } from "@/lib/api";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/constants";
import { getErrorMessage } from "@/lib/utils";
import type {
  DeviceNameResponse,
  RestoreReadinessResponse,
  WxAccount,
} from "@/types/amicite";

interface SettingsPageProps {
  accounts: WxAccount[];
  onRefreshAccounts: () => Promise<void>;
  onStartAddAccount: () => void;
  onStartImport: (suggestedPath?: string) => void;
  onExportArchive: (account: WxAccount) => Promise<void> | void;
  onStartRestore: (account: WxAccount) => void;
  onReloginAccount: (account: WxAccount) => void;
  onDeviceNameChange?: (info: DeviceNameResponse) => void;
}

export function SettingsPage({
  accounts,
  onRefreshAccounts,
  onStartAddAccount,
  onStartImport,
  onExportArchive,
  onStartRestore,
  onReloginAccount,
  onDeviceNameChange,
}: SettingsPageProps) {
  const [selectedWxid, setSelectedWxid] = useState<string>("");
  const [deviceInfo, setDeviceInfo] = useState<DeviceNameResponse | null>(null);
  const [customDeviceInput, setCustomDeviceInput] = useState("");
  const [savingDeviceName, setSavingDeviceName] = useState(false);
  const [backupPath, setBackupPath] = useState<string>("");
  const [savedPath, setSavedPath] = useState<string>("");
  const [storageMeta, setStorageMeta] = useState<{
    effective_dir?: string;
    effective_db_path?: string;
    effective_media_cache_dir?: string;
    is_custom?: boolean;
  }>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [savingPath, setSavingPath] = useState(false);
  const [readiness, setReadiness] = useState<RestoreReadinessResponse | null>(null);
  const [loadingReadiness, setLoadingReadiness] = useState(false);

  const [havePwd, setHavePwd] = useState(false);
  const [oldPwd, setOldPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");
  const [showOld, setShowOld] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [savingPwd, setSavingPwd] = useState(false);

  useEffect(() => {
    let active = true;
    void api
      .getDeviceName()
      .then((res) => {
        if (!active || res.code !== 1) return;
        setDeviceInfo(res);
        setCustomDeviceInput(res.custom_device_name || "");
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (accounts.length === 0) {
      setSelectedWxid("");
      return;
    }
    if (!selectedWxid || !accounts.some((a) => a.wxid === selectedWxid)) {
      setSelectedWxid(accounts[0].wxid);
    }
  }, [accounts, selectedWxid]);

  const refreshReadiness = useCallback(async (wxid: string) => {
    if (!wxid) {
      setReadiness(null);
      return;
    }
    setLoadingReadiness(true);
    try {
      const res = await api.getRestoreStatus(wxid, { includeReadiness: true });
      setReadiness(res.code === 1 ? extractRestoreReadiness(res) : null);
    } catch {
      setReadiness(null);
    } finally {
      setLoadingReadiness(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const loadSettingsFor = async () => {
      try {
        const pathRes = await api.getStoragePath(selectedWxid || undefined);
        if (!active) return;
        const p = pathRes.path ?? "";
        setBackupPath(p);
        setSavedPath(p);
        setStorageMeta({
          effective_dir: pathRes.effective_dir,
          effective_db_path: pathRes.effective_db_path,
          effective_media_cache_dir: pathRes.effective_media_cache_dir,
          is_custom: pathRes.is_custom,
        });

        if (selectedWxid) {
          const [pwdRes, rdRes] = await Promise.allSettled([
            api.havePwd(selectedWxid),
            api.getRestoreStatus(selectedWxid, { includeReadiness: true }),
          ]);
          if (!active) return;
          if (pwdRes.status === "fulfilled") {
            setHavePwd(Boolean(pwdRes.value.isok));
          }
          if (rdRes.status === "fulfilled" && rdRes.value.code === 1) {
            setReadiness(extractRestoreReadiness(rdRes.value));
          } else {
            setReadiness(null);
          }
        } else {
          setHavePwd(false);
          setReadiness(null);
        }
        setOldPwd("");
        setNewPwd("");
        setConfirmPwd("");
      } catch (err) {
        if (active) {
          toast.error(getErrorMessage(err, "加载设置失败"));
        }
      }
    };
    void loadSettingsFor();
    return () => {
      active = false;
    };
  }, [selectedWxid]);

  const selectedAccount = accounts.find((a) => a.wxid === selectedWxid) ?? null;
  const isPathDirty = backupPath.trim() !== savedPath.trim();

  const handleSaveDeviceName = async () => {
    setSavingDeviceName(true);
    try {
      const res = await api.setDeviceName(customDeviceInput.trim());
      if (res.code !== 1) {
        toast.error(res.msg || "保存设备名称失败");
        return;
      }
      setDeviceInfo(res);
      setCustomDeviceInput(res.custom_device_name || "");
      onDeviceNameChange?.(res);
      toast.success("设备名称设置已保存");
    } catch (err) {
      toast.error(getErrorMessage(err, "保存设备名称失败"));
    } finally {
      setSavingDeviceName(false);
    }
  };

  const handleSavePath = async () => {
    const trimmed = backupPath.trim();
    setSavingPath(true);
    try {
      const res = await api.setStoragePath(trimmed, selectedWxid || undefined);
      if (res.code !== 1) {
        toast.error(res.msg || "保存存储路径失败");
        return;
      }
      const nextSaved = res.path ?? trimmed;
      setSavedPath(nextSaved);
      setBackupPath(nextSaved);
      setStorageMeta({
        effective_dir: res.effective_dir,
        effective_db_path: res.effective_db_path,
        effective_media_cache_dir: res.effective_media_cache_dir,
        is_custom: res.is_custom,
      });
      toast.success(
        res.migrated
          ? "存储目录已保存并自动迁移当前账号数据"
          : nextSaved
          ? selectedWxid
            ? "该账号独立存储目录已生效"
            : "默认存储目录已保存"
          : "已恢复为默认存储目录"
      );
      await onRefreshAccounts();
    } catch (err) {
      toast.error(getErrorMessage(err, "保存存储路径失败"));
    } finally {
      setSavingPath(false);
    }
  };

  const handleSavePwd = async () => {
    if (havePwd && !oldPwd) {
      toast.warning("请先输入原密码");
      return;
    }
    if (newPwd.length < PASSWORD_MIN_LENGTH || newPwd.length > PASSWORD_MAX_LENGTH) {
      toast.error(
        `密码长度需为 ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} 位，建议包含字母、数字或符号`
      );
      return;
    }
    if (newPwd !== confirmPwd) {
      toast.error("两次输入的新密码不一致");
      return;
    }
    if (!selectedWxid) return;

    setSavingPwd(true);
    try {
      const res = await api.setPwd(selectedWxid, oldPwd, newPwd);
      if (res.code !== 1 || !res.isok) {
        toast.error("原密码校验失败");
        return;
      }
      setHavePwd(true);
      setOldPwd("");
      setNewPwd("");
      setConfirmPwd("");
      toast.success(havePwd ? "访问密码已更新" : "访问密码已开启");
      await onRefreshAccounts();
    } catch (err) {
      toast.error(getErrorMessage(err, "保存访问密码失败"));
    } finally {
      setSavingPwd(false);
    }
  };

  const handleClearPwd = async () => {
    if (!selectedWxid) return;
    if (!oldPwd) {
      toast.warning("请输入原密码");
      return;
    }
    setSavingPwd(true);
    try {
      const res = await api.setPwd(selectedWxid, oldPwd, "");
      if (res.code === 1 && res.isok) {
        toast.success("已关闭访问密码");
        setHavePwd(false);
        setOldPwd("");
        setNewPwd("");
        setConfirmPwd("");
        await onRefreshAccounts();
      } else {
        toast.error("原密码错误");
      }
    } catch (err) {
      toast.error(getErrorMessage(err, "关闭密码失败"));
    } finally {
      setSavingPwd(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight">设置</h1>

        {accounts.length > 0 && (
          <div className="w-full sm:w-72">
            <Label htmlFor="settings-account-select" className="sr-only">
              选择配置账号
            </Label>
            <Select value={selectedWxid} onValueChange={setSelectedWxid}>
              <SelectTrigger
                id="settings-account-select"
                aria-label="选择配置账号"
                className="w-full bg-card"
              >
                <SelectValue placeholder="选择配置账号" />
              </SelectTrigger>
              <SelectContent>
                {accounts.map((acc) => {
                  const name = acc.nickname || acc.wxid;
                  return (
                    <SelectItem key={acc.wxid} value={acc.wxid}>
                      <div className="flex items-center gap-2">
                        <Avatar className="size-5 rounded-md">
                          <AvatarImage src={acc.head} />
                          <AvatarFallback className="rounded-md text-[10px]">
                            {name.slice(0, 1)}
                          </AvatarFallback>
                        </Avatar>
                        <span className="truncate">{name}</span>
                        <span className="text-xs text-muted-foreground">
                          ({isAccountOnline(acc) ? "已接入" : "离线"})
                        </span>
                      </div>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>

      {selectedAccount && (
        <div className="flex items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3 shadow-2xs">
          <div className="flex items-center gap-3 min-w-0">
            <Avatar className="size-9 rounded-lg border shrink-0">
              <AvatarImage src={selectedAccount.head} />
              <AvatarFallback className="rounded-lg text-xs font-semibold">
                {(selectedAccount.nickname || "微").slice(0, 1)}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <p className="text-sm font-medium truncate">
                {selectedAccount.nickname || selectedAccount.wxid}
              </p>
              <p className="text-xs text-muted-foreground font-mono truncate">
                {selectedAccount.alias || selectedAccount.wxid}
              </p>
            </div>
          </div>
          <Badge variant={isAccountOnline(selectedAccount) ? "success" : "secondary"}>
            {isAccountOnline(selectedAccount) ? "已接入" : "离线可看"}
          </Badge>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5">
        <Card className="gap-4 py-5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Laptop className="size-4 text-primary" />
              设备名称
            </CardTitle>
            <CardDescription>
              {deviceInfo?.local_device_name
                ? "已自动识别当前设备名称，扫码与同步时将直接展示该名称"
                : "未自动检测到设备名称，可在下方手动设置"}
            </CardDescription>
            <CardAction>
              <Badge
                variant={
                  deviceInfo?.source === "local"
                    ? "success"
                    : deviceInfo?.source === "custom"
                    ? "secondary"
                    : "outline"
                }
                className="max-w-56"
                title={
                  deviceInfo?.source === "local"
                    ? deviceInfo.local_device_name || "本地设备"
                    : undefined
                }
              >
                <span className="truncate">
                  {deviceInfo?.source === "local"
                    ? deviceInfo.local_device_name || "已自动识别"
                    : deviceInfo?.source === "custom"
                    ? deviceInfo.custom_device_name || "已自定义"
                    : "未设置"}
                </span>
              </Badge>
            </CardAction>
          </CardHeader>

          <CardContent className="space-y-3">
            {deviceInfo && !deviceInfo.local_device_name && (
              <Alert variant="warning" className="px-3.5 py-2.5">
                <AlertDescription className="text-xs">
                  未检测到宿主机本地设备名称，请手动填写一个易于辨识的设备名。
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-3 pt-1">
              <div className="space-y-2">
                <Label htmlFor="settings-device-name" className="text-xs text-muted-foreground">
                  {deviceInfo?.local_device_name
                    ? "备用设备名称（仅当无法读取本地设备名时生效）"
                    : "自定义设备名称"}
                </Label>
                <Input
                  id="settings-device-name"
                  value={customDeviceInput}
                  onChange={(e) => setCustomDeviceInput(e.target.value)}
                  placeholder="例如：我的 MacBook Air / 家里 NAS"
                  maxLength={64}
                />
              </div>
            </div>
          </CardContent>

          <CardFooter className="justify-between gap-2 border-t [.border-t]:pt-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!customDeviceInput && !deviceInfo?.custom_device_name}
              onClick={() => setCustomDeviceInput("")}
            >
              <RotateCcw className="size-3.5" />
              清空自定义
            </Button>

            <Button
              size="sm"
              disabled={
                savingDeviceName ||
                customDeviceInput.trim() === (deviceInfo?.custom_device_name ?? "")
              }
              onClick={() => void handleSaveDeviceName()}
            >
              <Save className="size-3.5" />
              {savingDeviceName ? "保存中..." : "保存设备名"}
            </Button>
          </CardFooter>
        </Card>

        <Card className="gap-4 py-5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <HardDrive className="size-4 text-primary" />
              存储目录
            </CardTitle>
            <CardDescription>
              存储路径已由系统自动分配，开箱即可直接备份与浏览，无需手动设置
            </CardDescription>
            <CardAction>
              <Badge variant={storageMeta.is_custom || savedPath ? "secondary" : "success"}>
                {storageMeta.is_custom
                  ? "自定义账号目录"
                  : savedPath
                  ? "自定义默认目录"
                  : "系统自动管理"}
              </Badge>
            </CardAction>
          </CardHeader>

          <CardContent className="space-y-3">
            {(storageMeta.effective_db_path || storageMeta.effective_dir) && (
              <div className="rounded-lg border bg-muted/25 px-3 py-2.5 text-[11px] text-muted-foreground space-y-1 font-mono break-all">
                {storageMeta.effective_db_path ? (
                  <p>
                    <span className="font-sans font-medium text-foreground">当前数据库：</span>
                    {storageMeta.effective_db_path}
                  </p>
                ) : (
                  <p>
                    <span className="font-sans font-medium text-foreground">默认目录：</span>
                    {storageMeta.effective_dir}
                  </p>
                )}
                {storageMeta.effective_media_cache_dir && (
                  <p>
                    <span className="font-sans font-medium text-foreground">媒体缓存：</span>
                    {storageMeta.effective_media_cache_dir}
                  </p>
                )}
              </div>
            )}

            <div className="space-y-3 pt-1">
              <div className="space-y-2">
                <Label htmlFor="backup-target-path" className="text-xs text-muted-foreground">
                  {selectedAccount ? "为当前账号指定其他存储目录（修改后自动迁移）" : "全局自定义存储目录"}
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="backup-target-path"
                    value={backupPath}
                    onChange={(e) => setBackupPath(e.target.value)}
                    placeholder="/data/accounts"
                    className="font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setPickerOpen(true)}
                  >
                    <FolderOpen className="size-4" />
                    浏览
                  </Button>
                </div>
              </div>
            </div>
          </CardContent>

          <CardFooter className="justify-between gap-2 border-t [.border-t]:pt-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!backupPath && !savedPath}
              onClick={() => setBackupPath("")}
            >
              <RotateCcw className="size-3.5" />
              恢复默认路径
            </Button>

            <Button
              size="sm"
              disabled={savingPath || !isPathDirty}
              onClick={() => void handleSavePath()}
            >
              <Save className="size-3.5" />
              {savingPath ? "保存中..." : "应用路径"}
            </Button>
          </CardFooter>
        </Card>

        <StorageCacheBanner
          variant="card"
          onCleaned={() => onRefreshAccounts()}
          onReviewMigration={(dirPath) => onStartImport(dirPath)}
        />

        <SettingsRestoreCard
          selectedAccount={selectedAccount}
          readiness={readiness}
          loadingReadiness={loadingReadiness}
          onRefreshReadiness={(wxid) => void refreshReadiness(wxid)}
          onStartAddAccount={onStartAddAccount}
          onReloginAccount={onReloginAccount}
          onStartRestore={onStartRestore}
        />

        <SettingsMigrationCard
          selectedAccount={selectedAccount}
          onStartImport={() => onStartImport()}
          onExportArchive={onExportArchive}
        />

        <SettingsPasswordCard
          selectedWxid={selectedWxid}
          havePwd={havePwd}
          oldPwd={oldPwd}
          newPwd={newPwd}
          confirmPwd={confirmPwd}
          showOld={showOld}
          showNew={showNew}
          showConfirm={showConfirm}
          savingPwd={savingPwd}
          onOldPwdChange={setOldPwd}
          onNewPwdChange={setNewPwd}
          onConfirmPwdChange={setConfirmPwd}
          onToggleShowOld={() => setShowOld((v) => !v)}
          onToggleShowNew={() => setShowNew((v) => !v)}
          onToggleShowConfirm={() => setShowConfirm((v) => !v)}
          onClearPwd={() => void handleClearPwd()}
          onSavePwd={() => void handleSavePwd()}
          onStartImport={() => onStartImport()}
        />
      </div>

      <FolderPickerDialog
        open={pickerOpen}
        initialPath={backupPath || "/data"}
        onOpenChange={setPickerOpen}
        onSelect={(p) => setBackupPath(p)}
      />
    </div>
  );
}
