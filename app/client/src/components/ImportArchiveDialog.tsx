import { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileArchive,
  FolderOpen,
  FolderSearch,
  HardDriveDownload,
  Loader2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { FolderPickerDialog } from "@/components/FolderPickerDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, formatBytes, formatUnixTime } from "@/lib/api";
import type {
  ImportArchiveResult,
  WxBackupImportResponse,
  WxBackupScanAccount,
} from "@/types/amicite";

interface ImportArchiveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result?: ImportArchiveResult) => Promise<void> | void;
}

export function ImportArchiveDialog({
  open,
  onOpenChange,
  onImported,
}: ImportArchiveDialogProps) {
  const [activeTab, setActiveTab] = useState<"wxbackup" | "archive">("wxbackup");

  // ---- Tab 1: 微备份目录迁移 ----
  const [folderPath, setFolderPath] = useState("/protocol-shares");
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scannedPath, setScannedPath] = useState("");
  const [scannedAccounts, setScannedAccounts] = useState<WxBackupScanAccount[]>([]);
  const [selectedWxids, setSelectedWxids] = useState<string[]>([]);
  const [scanHints, setScanHints] = useState<string[]>([]);
  const [scanError, setScanError] = useState("");
  const [mediaMode, setMediaMode] = useState<"copy" | "reference">("copy");
  const [migrating, setMigrating] = useState(false);
  const [migrateError, setMigrateError] = useState("");
  const [migrateResult, setMigrateResult] = useState<WxBackupImportResponse | null>(null);

  // ---- Tab 2: 兰言迁移包 / .db ----
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [wxidOverride, setWxidOverride] = useState("");
  const [nicknameOverride, setNicknameOverride] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [errorMsg, setErrorMsg] = useState("");
  const [result, setResult] = useState<ImportArchiveResult | null>(null);

  const isRawDbFile = Boolean(
    selectedFile && !/\.(tar\.gz|tgz)$/i.test(selectedFile.name)
  );
  const isBusy = uploading || migrating || scanning;

  const resetState = () => {
    setActiveTab("wxbackup");
    setFolderPath("/protocol-shares");
    setFolderPickerOpen(false);
    setScanning(false);
    setScannedPath("");
    setScannedAccounts([]);
    setSelectedWxids([]);
    setScanHints([]);
    setScanError("");
    setMediaMode("copy");
    setMigrating(false);
    setMigrateError("");
    setMigrateResult(null);

    setSelectedFile(null);
    setDragOver(false);
    setWxidOverride("");
    setNicknameOverride("");
    setUploading(false);
    setUploadPct(0);
    setErrorMsg("");
    setResult(null);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if ((uploading || migrating) && !nextOpen) return;
    if (!nextOpen) {
      resetState();
    }
    onOpenChange(nextOpen);
  };

  const handleScanFolder = async (overridePath?: string) => {
    const target = (overridePath ?? folderPath).trim();
    if (!target) {
      toast.warning("请输入或选择原微备份数据文件夹路径");
      return;
    }
    setScanning(true);
    setScanError("");
    setMigrateError("");
    setMigrateResult(null);
    setScanHints([]);
    try {
      const res = await api.scanWxBackupFolder(target);
      if (res.code !== 1) {
        throw new Error(res.msg || "扫描目录失败");
      }
      setScannedPath(res.folder_path);
      setScannedAccounts(res.accounts);
      setSelectedWxids(res.accounts.map((a) => a.wxid));
      setScanHints(res.hints ?? []);
      if (res.accounts.length > 0) {
        toast.success(`已识别 ${res.accounts.length} 个微备份账号`);
      } else {
        toast.info(res.hints?.[0] || "未发现可迁移的微备份数据库");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "扫描目录失败";
      setScannedAccounts([]);
      setSelectedWxids([]);
      setScanError(msg);
      toast.error(msg);
    } finally {
      setScanning(false);
    }
  };

  const toggleWxid = (wxid: string, checked: boolean) => {
    setSelectedWxids((prev) =>
      checked ? (prev.includes(wxid) ? prev : [...prev, wxid]) : prev.filter((id) => id !== wxid)
    );
  };

  const handleStartWxBackupMigrate = async () => {
    const target = (scannedPath || folderPath).trim();
    if (!target) {
      toast.warning("请先选择并扫描微备份目录");
      return;
    }
    if (selectedWxids.length === 0) {
      toast.warning("请至少勾选一个要迁移的账号");
      return;
    }
    setMigrating(true);
    setMigrateError("");
    try {
      const res = await api.importWxBackupFolder({
        path: target,
        wxids: selectedWxids,
        media_mode: mediaMode,
        async: true,
      });
      if (res.code !== 1) {
        throw new Error(res.msg || "微备份数据迁移失败");
      }
      if (res.started) {
        await Promise.resolve(onImported());
        toast.info("已转入后台迁移", {
          description: "可在「我的账号」卡片查看实时进度，期间可自由使用其他功能。",
        });
        resetState();
        onOpenChange(false);
        return;
      }
      setMigrateResult(res);
      const migratedAccounts = res.accounts ?? [];
      toast.success(
        `已迁移 ${migratedAccounts.length} 个账号，新增 ${(res.total_added_messages ?? 0).toLocaleString()} 条消息`
      );
      await Promise.resolve(onImported());
    } catch (err) {
      const msg = err instanceof Error ? err.message : "微备份数据迁移失败";
      setMigrateError(msg);
      toast.error(msg);
    } finally {
      setMigrating(false);
    }
  };

  const handlePickFile = (file: File | undefined) => {
    if (!file) return;
    setSelectedFile(file);
    setErrorMsg("");
    setResult(null);
    setUploadPct(0);
  };

  const handleStartArchiveImport = async () => {
    if (!selectedFile) {
      toast.warning("请先选择要导入的迁移包或 .db 数据库文件");
      return;
    }

    setUploading(true);
    setUploadPct(0);
    setErrorMsg("");
    try {
      const res = await api.importMigrationPackage(selectedFile, {
        wxid: isRawDbFile ? wxidOverride.trim() || undefined : undefined,
        nickname: isRawDbFile ? nicknameOverride.trim() || undefined : undefined,
        onProgress: (pct) => setUploadPct(pct),
      });
      if (res.code !== 1 || !res.imported) {
        throw new Error(res.msg || "导入备份失败");
      }
      setResult(res.imported);
      toast.success(`已导入账号 ${res.imported.nickname || res.imported.wxid}`);
      await Promise.resolve(onImported(res.imported));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "导入失败";
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setUploading(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-[580px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <HardDriveDownload className="size-4 text-primary" />
              导入历史备份数据
            </DialogTitle>
            <DialogDescription>
              支持直接扫描原「微备份」文件夹自动解析迁移，或导入兰言导出的{" "}
              <span className="font-mono text-foreground">.tar.gz</span> /{" "}
              <span className="font-mono text-foreground">.db</span> 归档文件。
            </DialogDescription>
          </DialogHeader>

          <Tabs
            value={activeTab}
            onValueChange={(v) => setActiveTab(v === "archive" ? "archive" : "wxbackup")}
            className="space-y-3"
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="wxbackup" disabled={uploading || migrating}>
                <FolderSearch className="size-3.5" />
                微备份目录迁移
              </TabsTrigger>
              <TabsTrigger value="archive" disabled={uploading || migrating}>
                <FileArchive className="size-3.5" />
                兰言迁移包 / .db
              </TabsTrigger>
            </TabsList>

            <TabsContent value="wxbackup" className="space-y-3.5">
              <div className="space-y-1.5">
                <Label htmlFor="wxbackup-folder-input" className="text-xs">
                  原微备份文件夹路径（支持 shares、WeChatFiles 或单个 wxid 目录）
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="wxbackup-folder-input"
                    value={folderPath}
                    onChange={(e) => setFolderPath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isBusy) {
                        e.preventDefault();
                        void handleScanFolder();
                      }
                    }}
                    placeholder="/protocol-shares 或 /path/to/WeChatFiles"
                    className="font-mono text-xs"
                    disabled={migrating || scanning}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={migrating || scanning}
                    onClick={() => setFolderPickerOpen(true)}
                  >
                    <FolderOpen className="size-4" />
                    浏览
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={migrating || scanning || !folderPath.trim()}
                    onClick={() => void handleScanFolder()}
                  >
                    {scanning ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        扫描中
                      </>
                    ) : (
                      "扫描识别"
                    )}
                  </Button>
                </div>
              </div>

              {scanError && (
                <Alert variant="destructive">
                  <AlertCircle className="size-4" />
                  <AlertTitle>扫描失败</AlertTitle>
                  <AlertDescription>{scanError}</AlertDescription>
                </Alert>
              )}

              {scanHints.length > 0 && scannedAccounts.length === 0 && (
                <Alert>
                  <AlertCircle className="size-4" />
                  <AlertTitle>未检测到可迁移账号</AlertTitle>
                  <AlertDescription className="space-y-1">
                    {scanHints.map((h) => (
                      <p key={h}>{h}</p>
                    ))}
                  </AlertDescription>
                </Alert>
              )}

              {scannedAccounts.length > 0 && !migrateResult && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      已识别 {scannedAccounts.length} 个账号（已选 {selectedWxids.length} 个）
                    </span>
                    <span className="font-mono truncate max-w-[260px]" title={scannedPath}>
                      {scannedPath}
                    </span>
                  </div>

                  <ScrollArea className="max-h-48 rounded-xl border p-2.5">
                    <div className="space-y-2">
                      {scannedAccounts.map((acc) => {
                        const checked = selectedWxids.includes(acc.wxid);
                        const checkboxId = `wxbackup-acc-${acc.wxid}`;
                        return (
                          <div
                            key={acc.wxid}
                            className="flex items-start gap-2.5 rounded-lg border bg-card p-2.5 transition-colors hover:bg-muted/30"
                          >
                            <Checkbox
                              id={checkboxId}
                              checked={checked}
                              disabled={migrating}
                              onCheckedChange={(v) => toggleWxid(acc.wxid, v === true)}
                              className="mt-0.5"
                            />
                            <Label
                              htmlFor={checkboxId}
                              className="flex-1 min-w-0 cursor-pointer flex flex-col items-start gap-1 font-normal"
                            >
                              <div className="flex flex-wrap items-center gap-1.5 w-full">
                                <span className="text-sm font-medium text-foreground truncate">
                                  {acc.nickname || acc.wxid}
                                </span>
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {acc.wxid}
                                </span>
                                {acc.already_exists && (
                                  <Badge variant="secondary" className="text-[10px]">
                                    增量合并（已有 {acc.existing_messages.toLocaleString()} 条）
                                  </Badge>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                                <span>{acc.sessions_count.toLocaleString()} 个会话</span>
                                <span>{acc.messages_count.toLocaleString()} 条消息</span>
                                <span>约 {formatBytes(acc.estimated_size_bytes)}</span>
                                {(acc.has_backup_media || acc.has_migration_media) && (
                                  <span className="text-primary">含离线媒体文件</span>
                                )}
                                {acc.last_msg_time > 0 && (
                                  <span>最新 {formatUnixTime(acc.last_msg_time)}</span>
                                )}
                              </div>
                            </Label>
                          </div>
                        );
                      })}
                    </div>
                  </ScrollArea>

                  <div className="rounded-xl border bg-muted/20 p-3 space-y-2">
                    <p className="text-xs font-medium text-foreground">媒体文件整理方式</p>
                    <RadioGroup
                      value={mediaMode}
                      onValueChange={(v) => setMediaMode(v === "reference" ? "reference" : "copy")}
                      disabled={migrating}
                      className="grid gap-2"
                    >
                      <div className="flex items-start gap-2.5">
                        <RadioGroupItem value="copy" id="wxbackup-media-copy" className="mt-0.5" />
                        <Label
                          htmlFor="wxbackup-media-copy"
                          className="cursor-pointer flex flex-col items-start gap-0.5 font-normal"
                        >
                          <span className="text-xs font-medium text-foreground">
                            复制到兰言独立存储目录（推荐）
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            仅提取聊天图片、语音、视频和文件，自动跳过加密临时块；后续可安全删除原微备份目录
                          </span>
                        </Label>
                      </div>
                      <div className="flex items-start gap-2.5">
                        <RadioGroupItem
                          value="reference"
                          id="wxbackup-media-ref"
                          className="mt-0.5"
                        />
                        <Label
                          htmlFor="wxbackup-media-ref"
                          className="cursor-pointer flex flex-col items-start gap-0.5 font-normal"
                        >
                          <span className="text-xs font-medium text-foreground">
                            原地引用原目录媒体（零拷贝省空间）
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            仅迁移消息与通讯录到兰言数据库，附件继续直接读取原文件夹（适合大容量 NAS 原地挂载）
                          </span>
                        </Label>
                      </div>
                    </RadioGroup>
                  </div>
                </div>
              )}

              {migrating && (
                <Alert variant="info">
                  <Loader2 className="size-4 animate-spin" />
                  <AlertTitle>正在读取、解密并重建索引...</AlertTitle>
                  <AlertDescription>
                    正在解析微备份消息内容、整理联系人与媒体资源并构建全文检索索引，数据较多时请稍候。
                  </AlertDescription>
                </Alert>
              )}

              {migrateError && (
                <Alert variant="destructive">
                  <AlertCircle className="size-4" />
                  <AlertTitle>迁移未成功</AlertTitle>
                  <AlertDescription>{migrateError}</AlertDescription>
                </Alert>
              )}

              {migrateResult && (
                <Alert variant="success">
                  <CheckCircle2 className="size-4" />
                  <AlertTitle>微备份数据迁移完成</AlertTitle>
                  <AlertDescription className="space-y-1.5">
                    {(migrateResult.accounts ?? []).map((acc) => (
                      <div key={acc.wxid} className="text-xs space-y-0.5">
                        <p>
                          账号：<strong className="text-foreground">{acc.nickname}</strong>{" "}
                          <span className="font-mono text-muted-foreground">({acc.wxid})</span>
                        </p>
                        <p className="tabular-nums text-muted-foreground">
                          共 {acc.sessions_count.toLocaleString()} 个会话、
                          {acc.messages_count.toLocaleString()} 条消息（本次新增{" "}
                          {acc.added_messages.toLocaleString()} 条
                          {acc.media_files_copied > 0
                            ? `，复制 ${acc.media_files_copied.toLocaleString()} 个媒体文件`
                            : acc.media_mode === "reference"
                            ? "，已关联原目录媒体"
                            : ""}
                          ）
                        </p>
                      </div>
                    ))}
                  </AlertDescription>
                </Alert>
              )}
            </TabsContent>

            <TabsContent value="archive" className="space-y-4">
              <input
                ref={inputRef}
                type="file"
                accept=".tar.gz,.tgz,.gz,.db,.sqlite"
                className="hidden"
                onChange={(e) => {
                  handlePickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />

              <div
                role="button"
                tabIndex={0}
                onClick={() => !uploading && inputRef.current?.click()}
                onKeyDown={(e) => {
                  if ((e.key === "Enter" || e.key === " ") && !uploading) {
                    e.preventDefault();
                    inputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!uploading) setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (!uploading) {
                    handlePickFile(e.dataTransfer.files?.[0]);
                  }
                }}
                className={`flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center transition-colors ${
                  dragOver
                    ? "border-primary bg-primary/5"
                    : "border-border bg-muted/20 hover:bg-muted/40"
                } ${uploading ? "pointer-events-none opacity-60" : "cursor-pointer"}`}
              >
                <div className="flex size-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <Upload className="size-5" />
                </div>
                {selectedFile ? (
                  <>
                    <p className="text-sm font-medium text-foreground break-all">
                      {selectedFile.name}
                    </p>
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant="secondary" className="tabular-nums">
                        {formatBytes(selectedFile.size)}
                      </Badge>
                      <span>{isRawDbFile ? "单库文件 (.db)" : "完整迁移包 (.tar.gz)"}</span>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-medium text-foreground">
                      点击选择或拖拽备份文件到此处
                    </p>
                    <p className="text-xs text-muted-foreground">
                      支持 <span className="font-mono">.tar.gz</span> 迁移包或{" "}
                      <span className="font-mono">.db</span> 聊天数据库文件
                    </p>
                  </>
                )}
              </div>

              {isRawDbFile && !result && (
                <div className="rounded-xl border bg-muted/20 p-3.5 space-y-3">
                  <p className="text-xs text-muted-foreground">
                    导入原始 <span className="font-mono">.db</span>{" "}
                    时会自动识别账号元信息与历史消息中的微信号；如原库缺失元信息，可手动补充：
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="import-wxid" className="text-xs">
                        账号 wxid（可选）
                      </Label>
                      <Input
                        id="import-wxid"
                        value={wxidOverride}
                        onChange={(e) => setWxidOverride(e.target.value)}
                        placeholder="自动识别"
                        className="font-mono text-xs"
                        disabled={uploading}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="import-nickname" className="text-xs">
                        显示昵称（可选）
                      </Label>
                      <Input
                        id="import-nickname"
                        value={nicknameOverride}
                        onChange={(e) => setNicknameOverride(e.target.value)}
                        placeholder="自动识别"
                        className="text-xs"
                        disabled={uploading}
                      />
                    </div>
                  </div>
                </div>
              )}

              {uploading && (
                <div className="rounded-xl border bg-primary/5 p-3.5 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 font-medium text-primary">
                      <Loader2 className="size-3.5 animate-spin" />
                      {uploadPct >= 100 ? "正在校验数据库并恢复索引..." : "正在上传迁移包..."}
                    </span>
                    <span className="tabular-nums text-muted-foreground">{uploadPct}%</span>
                  </div>
                  <Progress value={uploadPct} />
                </div>
              )}

              {errorMsg && (
                <Alert variant="destructive">
                  <AlertCircle className="size-4" />
                  <AlertTitle>导入未成功</AlertTitle>
                  <AlertDescription>{errorMsg}</AlertDescription>
                </Alert>
              )}

              {result && (
                <Alert variant="success">
                  <CheckCircle2 className="size-4" />
                  <AlertTitle>导入完成，可直接浏览与导出</AlertTitle>
                  <AlertDescription className="space-y-1">
                    <p>
                      账号：
                      <strong className="text-foreground">{result.nickname || result.wxid}</strong>
                      <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                        ({result.wxid})
                      </span>
                    </p>
                    <p className="tabular-nums text-xs">
                      已同步 {result.sessions_count.toLocaleString()} 个会话、
                      {result.messages_count.toLocaleString()} 条消息
                      {result.media_files_restored > 0
                        ? `、${result.media_files_restored.toLocaleString()} 个缓存媒体文件`
                        : ""}
                    </p>
                  </AlertDescription>
                </Alert>
              )}
            </TabsContent>
          </Tabs>

          <DialogFooter className="gap-2 sm:justify-between">
            <Button
              variant="outline"
              disabled={uploading || migrating}
              onClick={() => handleOpenChange(false)}
            >
              {(activeTab === "wxbackup" ? migrateResult : result) ? "完成" : "关闭"}
            </Button>

            {activeTab === "wxbackup" && !migrateResult && (
              <Button
                disabled={migrating || scanning || selectedWxids.length === 0}
                onClick={() => void handleStartWxBackupMigrate()}
              >
                {migrating ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    迁移整理中...
                  </>
                ) : (
                  <>
                    <HardDriveDownload className="size-4" />
                    开始迁移导入
                  </>
                )}
              </Button>
            )}

            {activeTab === "archive" && !result && (
              <Button
                disabled={uploading || !selectedFile}
                onClick={() => void handleStartArchiveImport()}
              >
                {uploading ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    导入中...
                  </>
                ) : (
                  <>
                    <Upload className="size-4" />
                    开始导入
                  </>
                )}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <FolderPickerDialog
        open={folderPickerOpen}
        initialPath={folderPath || "/protocol-shares"}
        title="选择微备份数据目录"
        description="选择原微备份保存的 WeChatFiles 或单个 wxid 账号目录"
        onOpenChange={setFolderPickerOpen}
        onSelect={(picked) => {
          setFolderPath(picked);
          void handleScanFolder(picked);
        }}
      />
    </>
  );
}
