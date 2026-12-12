import * as React from "react";
import { cn } from "@/lib/utils";

type AvatarStatus = "idle" | "loaded" | "error";

const AvatarContext = React.createContext<{
  status: AvatarStatus;
  setStatus: React.Dispatch<React.SetStateAction<AvatarStatus>>;
}>({
  status: "idle",
  setStatus: () => undefined,
});

function Avatar({ className, ...props }: React.ComponentProps<"span">) {
  const [status, setStatus] = React.useState<AvatarStatus>("idle");
  const value = React.useMemo(() => ({ status, setStatus }), [status]);
  return (
    <AvatarContext.Provider value={value}>
      <span
        data-slot="avatar"
        className={cn(
          "relative flex size-8 shrink-0 overflow-hidden rounded-full",
          className
        )}
        {...props}
      />
    </AvatarContext.Provider>
  );
}

function AvatarImage({
  className,
  src,
  alt = "",
  loading = "lazy",
  decoding = "async",
  referrerPolicy = "no-referrer",
  onLoad,
  onError,
  ref,
  ...props
}: React.ComponentProps<"img">) {
  const { status, setStatus } = React.useContext(AvatarContext);
  const localRef = React.useRef<HTMLImageElement | null>(null);

  React.useEffect(() => {
    if (!src) {
      setStatus("error");
      return;
    }
    const el = localRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setStatus("loaded");
    } else {
      setStatus("idle");
    }
  }, [src, setStatus]);

  if (!src || status === "error") {
    return null;
  }

  return (
    <img
      ref={(node) => {
        localRef.current = node;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      }}
      data-slot="avatar-image"
      src={src}
      alt={alt}
      loading={loading}
      decoding={decoding}
      referrerPolicy={referrerPolicy}
      onLoad={(e) => {
        setStatus("loaded");
        onLoad?.(e);
      }}
      onError={(e) => {
        setStatus("error");
        onError?.(e);
      }}
      className={cn(
        "aspect-square size-full object-cover",
        status !== "loaded" && "pointer-events-none absolute inset-0 opacity-0",
        className
      )}
      {...props}
    />
  );
}

function AvatarFallback({ className, ...props }: React.ComponentProps<"span">) {
  const { status } = React.useContext(AvatarContext);
  if (status === "loaded") {
    return null;
  }
  return (
    <span
      data-slot="avatar-fallback"
      className={cn(
        "bg-muted text-muted-foreground flex size-full items-center justify-center rounded-full text-sm font-medium",
        className
      )}
      {...props}
    />
  );
}

export { Avatar, AvatarImage, AvatarFallback };
