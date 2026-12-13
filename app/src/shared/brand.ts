export const BRAND_EN = "Amicite";
export const BRAND_ZH = "兰言";
export const BRAND_NAME = "Amicite · 兰言";

/** Standalone vector mark matching `app/client/public/logo.svg` for offline exports. */
export const BRAND_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" role="img" aria-label="Amicite · 兰言 标志">
  <rect width="1024" height="1024" rx="180" fill="#FAF6EE" />
  <g stroke="#FAF6EE" stroke-width="14" stroke-linejoin="round" stroke-linecap="round">
    <polygon points="512,512 146,300 512,88" fill="#8CE5B4" />
    <polygon points="512,512 146,724 146,300" fill="#68D8A3" />
    <polygon points="512,512 512,936 146,724" fill="#179B6B" />
    <polygon points="512,512 512,88 878,300" fill="#12A870" />
    <polygon points="512,512 878,300 878,724" fill="#0E855C" />
    <polygon points="512,512 878,724 512,936" fill="#094A34" />
  </g>
  <g>
    <path d="M 258,298 H 558 A 46,46 0 0 1 604,344 V 476 A 46,46 0 0 1 558,522 H 348 L 284,578 Q 274,586 274,572 V 522 H 258 A 46,46 0 0 1 212,476 V 344 A 46,46 0 0 1 258,298 Z" fill="#FAF6EE" stroke="#FAF6EE" stroke-width="34" stroke-linejoin="round" />
    <path d="M 258,298 H 558 A 46,46 0 0 1 604,344 V 476 A 46,46 0 0 1 558,522 H 348 L 284,578 Q 274,586 274,572 V 522 H 258 A 46,46 0 0 1 212,476 V 344 A 46,46 0 0 1 258,298 Z" fill="#A7F0C8" stroke="#083B2A" stroke-width="18" stroke-linejoin="round" />
    <g stroke="#083B2A" stroke-width="16" stroke-linecap="round">
      <line x1="278" y1="366" x2="538" y2="366" />
      <line x1="278" y1="414" x2="538" y2="414" />
      <line x1="278" y1="462" x2="452" y2="462" />
    </g>
  </g>
  <g>
    <path d="M 466,478 H 766 A 46,46 0 0 1 812,524 V 656 A 46,46 0 0 1 766,702 H 750 V 752 Q 750,766 740,758 L 676,702 H 466 A 46,46 0 0 1 420,656 V 524 A 46,46 0 0 1 466,478 Z" fill="#FAF6EE" stroke="#FAF6EE" stroke-width="34" stroke-linejoin="round" />
    <path d="M 466,478 H 766 A 46,46 0 0 1 812,524 V 656 A 46,46 0 0 1 766,702 H 750 V 752 Q 750,766 740,758 L 676,702 H 466 A 46,46 0 0 1 420,656 V 524 A 46,46 0 0 1 466,478 Z" fill="#FBF2CF" />
    <path d="M 784,492 A 44,44 0 0 1 812,524 V 656 A 46,46 0 0 1 766,702 H 750 V 752 L 676,702 H 442 A 44,44 0 0 1 424,678 H 682 L 732,722 V 682 H 756 A 32,32 0 0 0 788,650 V 496 Z" fill="#E5D4A3" />
    <path d="M 466,478 H 766 A 46,46 0 0 1 812,524 V 656 A 46,46 0 0 1 766,702 H 750 V 752 Q 750,766 740,758 L 676,702 H 466 A 46,46 0 0 1 420,656 V 524 A 46,46 0 0 1 466,478 Z" fill="none" stroke="#083B2A" stroke-width="18" stroke-linejoin="round" />
    <g stroke="#083B2A" stroke-width="16" stroke-linecap="round">
      <line x1="486" y1="546" x2="746" y2="546" />
      <line x1="486" y1="594" x2="746" y2="594" />
      <line x1="486" y1="642" x2="660" y2="642" />
    </g>
  </g>
</svg>`;

function encodeUtf8Base64(svg: string): string {
  const globalBuf = (globalThis as { Buffer?: { from(input: string, enc: string): { toString(enc: string): string } } }).Buffer;
  if (globalBuf) {
    return globalBuf.from(svg, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function getBrandLogoDataUri(): string {
  return `data:image/svg+xml;base64,${encodeUtf8Base64(BRAND_LOGO_SVG)}`;
}
