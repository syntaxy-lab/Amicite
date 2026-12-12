import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

interface AccountAvatarWithStatusProps {
  src?: string;
  name: string;
  online: boolean;
  needsRelogin?: boolean;
  size?: "sm" | "lg";
}

/**
 * 账号头像及右下角在线/离线状态文字徽章。
 */
export function AccountAvatarWithStatus({
  src,
  name,
  online,
  needsRelogin = false,
  size = "lg",
}: AccountAvatarWithStatusProps) {
  const isCompact = size === "sm";
  const statusLabel = online ? "在线" : "离线";
  const statusTitle = online ? "在线" : needsRelogin ? "已掉线" : "离线";

  return (
    <div
      className={cn(
        "relative shrink-0",
        isCompact && "flex size-6 items-center justify-center"
      )}
    >
      <Avatar
        className={cn(
          "border",
          isCompact ? "size-6 rounded-md" : "size-12 rounded-xl"
        )}
      >
        <AvatarImage src={src} />
        <AvatarFallback
          className={cn(
            isCompact
              ? "rounded-md text-[11px] font-medium"
              : "rounded-xl text-base font-semibold"
          )}
        >
          {name.slice(0, 1)}
        </AvatarFallback>
      </Avatar>
      <Badge
        variant={online ? "success" : "secondary"}
        title={statusTitle}
        className={cn(
          "pointer-events-none absolute rounded-full font-medium shadow-xs",
          online
            ? "bg-success text-success-foreground"
            : "bg-secondary text-muted-foreground",
          isCompact
            ? "-bottom-1 -right-1.5 border border-sidebar px-1 py-0 text-[8px] leading-[11px]"
            : "-bottom-1 -right-1 border-2 border-card px-1.5 py-0 text-[10px] leading-4"
        )}
      >
        {statusLabel}
      </Badge>
    </div>
  );
}
