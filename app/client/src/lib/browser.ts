import { toast } from "sonner";

export function triggerFileDownload(hrefOrBlob: string | Blob, filename: string): void {
  const isBlob = typeof hrefOrBlob !== "string";
  const href = isBlob ? URL.createObjectURL(hrefOrBlob) : hrefOrBlob;
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  if (isBlob) {
    window.setTimeout(() => URL.revokeObjectURL(href), 1000);
  }
}

/** Copy text via Clipboard API when available, falling back to execCommand on HTTP LAN origins (including inside modal focus traps). */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialogHost = activeEl?.closest('[role="dialog"], [role="alertdialog"]');
  const mountTarget = dialogHost instanceof HTMLElement ? dialogHost : document.body;
  const selection = document.getSelection();
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }

  const textarea = document.createElement("textarea");
  try {
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.width = "1px";
    textarea.style.height = "1px";
    textarea.style.padding = "0";
    textarea.style.border = "0";
    textarea.style.opacity = "0.01";
    textarea.style.fontSize = "12pt";
    textarea.style.pointerEvents = "none";
    mountTarget.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) {
        selection.addRange(range);
      }
    }
    activeEl?.focus({ preventScroll: true });
  }
}

export async function copyTextWithToast(
  text: string,
  successMessage: string,
  errorMessage = "复制失败"
): Promise<boolean> {
  const ok = await copyTextToClipboard(text);
  if (ok) {
    toast.success(successMessage);
    return true;
  }
  toast.error(errorMessage);
  return false;
}
