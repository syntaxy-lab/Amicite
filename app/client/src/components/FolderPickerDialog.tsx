import { Fragment, useCallback, useEffect, useState } from "react";
import {
  ArrowUp,
  Folder,
  FolderPlus,
  HardDrive,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button, buttonVariants } from "@/components/ui/button";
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
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api, formatBytes } from "@/lib/api";

interface FolderPickerDialogProps {
  open: boolean;
  initialPath: string;
  title?: string;
  description?: string;
  onOpenChange: (open: boolean) => void;
  onSelect: (selectedPath: string) => void;
}

const PRESET_PATHS = ["/data/accounts", "/data", "/protocol-shares"];

export function FolderPickerDialog({
  open,
  initialPath,
  title = "选择存储目录",
  description = "选择或输入用于存放微信备份文件的本地目录路径",
  onOpenChange,
  onSelect,
}: FolderPickerDialogProps) {
  const [currentPath, setCurrentPath] = useState(initialPath || "/data");
  const [folders, setFolders] = useState<string[]>([]);
  const [quickRoots, setQuickRoots] = useState<string[]>(PRESET_PATHS);
  const [supportsBrowse, setSupportsBrowse] = useState(true);
  const [freeSpace, setFreeSpace] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creating, setCreating] = useState(false);

  const loadDir = useCallback(async (target: string) => {
    setLoading(true);
    try {
      const res = await api.listFolders(target);
      if (res.code === 1) {
        const resolvedPath = res.path || target;
        setCurrentPath(resolvedPath);
        if (Array.isArray(res.roots) && res.roots.length > 0) {
          setQuickRoots(res.roots);
        }
        if (res.folds && typeof res.folds === "object") {
          setSupportsBrowse(true);
          setFolders(Object.keys(res.folds).sort());
        } else {
          setSupportsBrowse(false);
          setFolders([]);
        }
        const diskInfo = res.disk?.[resolvedPath] ?? res.disk?.[target];
        setFreeSpace(diskInfo?.free ?? null);
      } else {
        toast.error(res.msg || "读取目录失败");
      }
    } catch {
      toast.error("无法读取目录列表，可直接手动输入路径");
      setSupportsBrowse(false);
      setFolders([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadDir(initialPath || "/data");
    }
  }, [open, initialPath, loadDir]);

  const goParent = () => {
    if (currentPath === "/" || !currentPath) return;
    const parts = currentPath.replace(/\/+$/, "").split("/").filter(Boolean);
    parts.pop();
    const parent = "/" + parts.join("/");
    void loadDir(parent);
  };

  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name || !supportsBrowse) return;
    setCreating(true);
    try {
      const res = await api.createFolder(currentPath, name);
      if (res.code === 1) {
        toast.success(`已创建目录 ${name}`);
        setNewFolderName("");
        await loadDir(currentPath);
      } else {
        toast.error(res.msg || "创建目录失败");
      }
    } catch {
      toast.error("创建目录失败");
    } finally {
      setCreating(false);
    }
  };

  const pathSegments = currentPath.split("/").filter(Boolean);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={goParent}
                  disabled={currentPath === "/" || !supportsBrowse}
                  aria-label="返回上级目录"
                >
                  <ArrowUp className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>返回上级目录</TooltipContent>
            </Tooltip>
            <Label htmlFor="folder-picker-path" className="sr-only">
              存储目录路径
            </Label>
            <Input
              id="folder-picker-path"
              value={currentPath}
              onChange={(e) => setCurrentPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void loadDir(currentPath.trim() || "/");
                }
              }}
              placeholder="/data/WeChatFiles"
              className="font-mono text-xs"
            />
            {supportsBrowse && (
              <>
                <Button
                  variant="secondary"
                  onClick={() => void loadDir(currentPath.trim() || "/")}
                >
                  打开
                </Button>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="icon"
                      disabled={loading}
                      onClick={() => void loadDir(currentPath.trim() || "/")}
                      aria-label="刷新目录列表"
                    >
                      <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>刷新</TooltipContent>
                </Tooltip>
              </>
            )}
          </div>

          {supportsBrowse && quickRoots.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground mr-0.5">快捷入口</span>
              {quickRoots.map((rootPath) => (
                <Button
                  key={rootPath}
                  type="button"
                  size="xs"
                  variant={currentPath === rootPath ? "default" : "outline"}
                  className="font-mono"
                  onClick={() => void loadDir(rootPath)}
                >
                  {rootPath === "/" ? "/ (根目录)" : rootPath}
                </Button>
              ))}
            </div>
          )}

          {supportsBrowse && pathSegments.length > 0 && (
            <Breadcrumb>
              <BreadcrumbList className="text-xs">
                <BreadcrumbItem>
                  <BreadcrumbLink asChild>
                    <button
                      type="button"
                      onClick={() => void loadDir("/")}
                      className={buttonVariants({
                        variant: "link",
                        size: "xs",
                        className:
                          "h-auto p-0 text-xs font-normal text-muted-foreground hover:text-foreground hover:no-underline",
                      })}
                    >
                      根目录
                    </button>
                  </BreadcrumbLink>
                </BreadcrumbItem>
                {pathSegments.map((seg, idx) => {
                  const target = "/" + pathSegments.slice(0, idx + 1).join("/");
                  const isLast = idx === pathSegments.length - 1;
                  return (
                    <Fragment key={target}>
                      <BreadcrumbSeparator />
                      <BreadcrumbItem>
                        {isLast ? (
                          <BreadcrumbPage>{seg}</BreadcrumbPage>
                        ) : (
                          <BreadcrumbLink asChild>
                            <button
                              type="button"
                              onClick={() => void loadDir(target)}
                              className={buttonVariants({
                                variant: "link",
                                size: "xs",
                                className:
                                  "h-auto p-0 text-xs font-normal text-muted-foreground hover:text-foreground hover:no-underline",
                              })}
                            >
                              {seg}
                            </button>
                          </BreadcrumbLink>
                        )}
                      </BreadcrumbItem>
                    </Fragment>
                  );
                })}
              </BreadcrumbList>
            </Breadcrumb>
          )}

          {freeSpace !== null && (
            <p className="text-xs text-muted-foreground tabular-nums">
              当前目录可用空间：{formatBytes(freeSpace)}
            </p>
          )}

          {supportsBrowse ? (
            <>
              <ScrollArea className="h-52 rounded-xl border p-2">
                {loading ? (
                  <div className="flex h-44 items-center justify-center text-sm text-muted-foreground">
                    <Loader2 className="mr-2 size-4 animate-spin" />
                    正在加载目录...
                  </div>
                ) : folders.length === 0 ? (
                  <div className="flex h-44 items-center justify-center text-xs text-muted-foreground">
                    当前目录下暂无子文件夹（可直接确认上方路径）
                  </div>
                ) : (
                  <div className="space-y-1">
                    {folders.map((folder) => {
                      const displayName =
                        folder.split("/").filter(Boolean).pop() ?? folder;
                      return (
                        <Button
                          key={folder}
                          type="button"
                          variant="ghost"
                          onClick={() => void loadDir(folder)}
                          className="w-full justify-start gap-2 px-2.5 font-normal"
                        >
                          <Folder className="size-4 text-primary shrink-0" />
                          <span className="truncate">{displayName}</span>
                        </Button>
                      );
                    })}
                  </div>
                )}
              </ScrollArea>

              <div className="flex items-center gap-2">
                <Label htmlFor="folder-picker-new" className="sr-only">
                  新建子文件夹名称
                </Label>
                <Input
                  id="folder-picker-new"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleCreateFolder();
                    }
                  }}
                  placeholder="输入新建子文件夹名称"
                />
                <Button
                  variant="outline"
                  disabled={!newFolderName.trim() || creating}
                  onClick={() => void handleCreateFolder()}
                >
                  <FolderPlus className="size-4" />
                  新建
                </Button>
              </div>
            </>
          ) : (
            <div className="rounded-xl border bg-muted/35 p-4 space-y-3">
              <div className="flex items-start gap-2.5 text-xs text-muted-foreground">
                <HardDrive className="size-4 text-primary shrink-0 mt-0.5" />
                <p className="leading-relaxed">
                  当前服务环境未启用远程目录树浏览，请在上方输入宿主机或容器内挂载的存储路径，或从下方推荐路径快速填充：
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {PRESET_PATHS.map((preset) => (
                  <Button
                    key={preset}
                    type="button"
                    size="sm"
                    variant={currentPath === preset ? "default" : "outline"}
                    className="font-mono"
                    onClick={() => setCurrentPath(preset)}
                  >
                    {preset}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            onClick={() => {
              onSelect(currentPath.trim() || "/data");
              onOpenChange(false);
            }}
          >
            确定使用此路径
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
