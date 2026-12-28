import type { LoginModalTarget } from "@/types/amicite";

export type { LoginModalTarget };

export interface LoginDialogProps {
  open: boolean;
  target: LoginModalTarget | null;
  deviceName?: string;
  onOpenChange: (open: boolean) => void;
  onSuccess: (opts?: { silent?: boolean; forceRefresh?: boolean }) => Promise<void> | void;
  onDeviceNameChange?: (name: string) => void;
  onRequestImport?: () => void;
}

export function normalizeQrSrc(qr: string): string {
  if (!qr) return "";
  if (qr.startsWith("data:") || qr.startsWith("http://") || qr.startsWith("https://")) {
    return qr;
  }
  return `data:image/png;base64,${qr}`;
}
