const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * 统一的 XML / CDATA 实体解码纯函数（SSOT）：
 * 供微信消息富文本 XML 摘要（`domain/messagePrimitives.ts`）与 Office OpenXML 文档预览解析（`media/officeParsers.ts`）共同复用。
 */
export function decodeXmlEntities(
  input: string,
  opts?: { unwrapCdata?: boolean; preserveUnknown?: boolean }
): string {
  if (!input) return "";
  const source = opts?.unwrapCdata
    ? input.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    : input;
  const preserveUnknown = opts?.preserveUnknown ?? false;

  return source.replace(
    /&#[xX]([0-9a-fA-F]+);|&#(\d+);|&([a-zA-Z0-9]+);/g,
    (
      match,
      hex: string | undefined,
      dec: string | undefined,
      named: string | undefined
    ) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : preserveUnknown
          ? match
          : "";
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : preserveUnknown
          ? match
          : "";
      }
      if (named !== undefined) {
        const resolved = NAMED_XML_ENTITIES[named];
        if (resolved !== undefined) return resolved;
      }
      return preserveUnknown ? match : "";
    }
  );
}
