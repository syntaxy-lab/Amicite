import { matchLegacyEmojiAt, resolveBracketEmojiToken } from "../shared/wechatEmojiCatalog.js";

const STOP_WORDS = new Set([
  "的", "了", "在", "是", "我", "有", "和", "就", "不", "人", "都", "一", "一个", "上", "也", "很", "到", "说", "要", "去", "你", "会", "着", "没有", "看", "好", "自己", "这", "那", "吗", "啊", "呢", "吧", "啦", "哈", "哈哈", "嗯", "哦", "把", "被", "让", "给", "跟", "对", "与", "及", "或", "但", "但是", "如果", "因为", "所以", "我们", "你们", "他们", "大家", "什么", "怎么", "可以", "已经", "还是", "一下", "一点", "这个", "那个", "时候", "现在", "今天", "明天", "昨天", "比较", "非常", "感觉", "觉得", "顺便", "这边", "那边", "就是", "不是", "还有", "这样", "那样", "这里", "那里", "图片", "文件", "语音", "视频", "链接", "位置", "转账", "红包",
  "the", "and", "for", "that", "this", "with", "you", "are", "was", "were", "have", "has", "had", "not", "but", "can", "will", "from", "your", "they", "his", "her", "she", "him", "its", "our", "out", "all", "get", "got", "just", "now", "how", "what", "when", "where", "who", "why", "which", "there", "here", "then", "than", "also", "into", "over", "only", "very", "more", "some", "any", "one", "two", "yes", "yep", "nah", "lol", "http", "https", "www", "com", "net", "org", "html", "xml", "json", "cdata", "amp", "quot", "apos", "nbsp", "null", "undefined", "true", "false",
  "const", "let", "var", "function", "return", "import", "export", "default", "class", "interface", "extends", "implements", "async", "await", "typeof", "instanceof", "void", "boolean", "string", "number", "object", "array", "enum", "struct", "impl", "pub", "mut", "println", "printf", "console", "classname", "usestate", "useeffect", "usememo", "usecallback", "useref", "xmlns", "utf", "utf8", "charset", "div", "span", "href", "src", "rgba", "hsla", "flex", "grid", "padding", "margin", "border", "localhost", "varchar", "integer", "bigint", "autoincrement", "elif", "lambda", "std", "nil", "err", "ctx", "req", "res", "argv", "argc", "errno", "stdout", "stderr", "stdin", "tsx", "jsx", "mjs", "cjs", "yml", "yaml", "toml", "public", "private", "protected", "static", "readonly", "throw", "catch", "finally", "switch", "break", "continue", "while", "yield", "none", "self", "cls", "select", "insert", "values", "distinct", "having", "primary", "foreign", "npm", "pnpm", "yarn", "npx", "sudo", "chmod", "mkdir", "curl", "wget", "eslint", "prettier", "webpack", "vite",
]);

const CODE_CSS_PREFIX_RE =
  /^(?:bg|text|border|rounded|flex|grid|items|justify|space|col|row|overflow|font|tracking|leading|shadow|opacity|ring|transition|duration|animate|cursor|pointer|select|inset|gap|max-w|min-w|max-h|min-h|px|py|pt|pb|pl|pr|mx|my|mt|mb|ml|mr)-/i;

const CHAT_PLACEHOLDER_RE =
  /\[(?:图片|语音|视频|动画表情|表情|文件|链接|引用消息|位置|消息|微信转账|微信红包|小程序|聊天记录)\]/g;

function isLikelyCodeLine(rawLine: string): boolean {
  const line = rawLine.trim();
  if (!line) return false;
  // Comments, shebangs, preprocessor directives, stack traces
  if (
    /^(?:\/\/|\/\*|\*\/|\*\s|<!--|#!|#(?:include|define|ifdef|ifndef|endif|pragma)\b)/.test(line) ||
    /^\s*at\s+(?:async\s+)?[\w.$<>]+\s*\(/.test(line) ||
    /^File\s+"[^"]+",\s+line\s+\d+/.test(line) ||
    /^Traceback\s*\(most recent call last\):/.test(line)
  ) {
    return true;
  }
  // JSON / object literal / pure bracket lines
  if (/^["'][A-Za-z0-9_.-]+["']\s*:\s*/.test(line) || /^[{}[\](),;]+$/.test(line)) {
    return true;
  }
  // CSS selector openings or CSS property declarations
  if (
    /^[.#@][A-Za-z_-][A-Za-z0-9_.:-]*\s*\{\s*$/.test(line) ||
    /^(?:display|position|flex(?:-\w+)?|grid(?:-\w+)?|margin(?:-\w+)?|padding(?:-\w+)?|border(?:-\w+)?|background(?:-\w+)?|color|font(?:-\w+)?|width|height|min-\w+|max-\w+|overflow|z-index|align-items|justify-content|gap|opacity|transform|transition)\s*:\s*[^;\n]+;?\s*$/i.test(
      line
    )
  ) {
    return true;
  }
  // Language declarations, imports, SQL, shell prompts
  if (
    /^(?:import\s+.+\s+from\s+|import\s+["'{*A-Za-z]|export\s+(?:default|const|let|var|function|async|class|interface|type|enum)\b|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=|function\s+[A-Za-z_$][\w$]*\s*\(|async\s+function\b|def\s+[A-Za-z_]\w*\s*\(|(?:public|private|protected)\s+(?:static\s+)?[\w<>[\]]+\s+[A-Za-z_]\w*|class\s+[A-Za-z_]\w*(?:\s+(?:extends|implements)\b|\s*[{(:])|interface\s+[A-Za-z_]\w*\s*[{<]|type\s+[A-Za-z_]\w*\s*=|struct\s+[A-Za-z_]\w*\s*\{|impl\s+[\w<>]+\s+(?:for|\{)|pub\s+(?:fn|struct|enum|mod|use)\b|fn\s+[A-Za-z_]\w*\s*\(|func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(|return\b[^a-zA-Z0-9\u4e00-\u9fa5]*[\w({["'`]|try\s*\{|catch\s*\(|finally\s*\{|switch\s*\([^)]+\)\s*\{|SELECT\b.+\bFROM\b|INSERT\s+INTO\b|UPDATE\b.+\bSET\b|DELETE\s+FROM\b|CREATE\s+(?:TABLE|INDEX|DATABASE)\b|ALTER\s+TABLE\b|DROP\s+TABLE\b)/i.test(
      line
    ) ||
    /^(?:\$|#)\s*(?:npm|pnpm|yarn|npx|node|python3?|pip3?|git|docker|kubectl|curl|wget|cd|ls|mkdir|rm|cp|mv|chmod|sudo|brew|apt|make|go|cargo|tsc|vite)\b/.test(
      line
    )
  ) {
    return true;
  }
  const cjkCount = (line.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  if (cjkCount <= 2) {
    if (/(?:=>|===|!==|&&|\|\||->)/.test(line) || /[A-Za-z_]\w*::[A-Za-z_]\w*/.test(line)) {
      return true;
    }
    if (/[;{}]\s*$/.test(line) && /[A-Za-z_]\w*\s*(?:[=:(.]|\(\))/.test(line)) return true;
  }
  return false;
}

export function sanitizeChatTextForKeywords(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  if (
    /^(?:[A-Za-z0-9_-]+:\s*)?(?:<\?xml\b|<msg\b|<sysmsg\b|<appmsg\b|<revokemsg\b|<voipinvitemsg\b|<!DOCTYPE\b)/i.test(
      trimmed
    )
  ) {
    return "";
  }
  if (
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))) &&
    /"[A-Za-z0-9_.-]+"\s*:/.test(trimmed)
  ) {
    return "";
  }

  const stripped = trimmed
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/<\?xml[\s\S]*?\?>/gi, " ")
    .replace(/<(msg|sysmsg|appmsg|revokemsg|voipinvitemsg|script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<\/?[A-Za-z_][A-Za-z0-9:_-]*(?:\s+[^<>]*)?\/?>/g, " ")
    .replace(/https?:\/\/[^\s<>"'()（）【】]+/gi, " ")
    .replace(/\bwww\.[^\s<>"'()（）【】]+/gi, " ")
    .replace(/\bwxid_[A-Za-z0-9_-]+\b/gi, " ")
    .replace(/(?:[A-Za-z]:)?(?:\/[A-Za-z0-9._-]+){2,}/g, " ")
    .replace(/(?:[A-Za-z]:)?(?:\\[A-Za-z0-9._-]+){2,}/g, " ")
    .replace(
      /\b[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|cpp|hpp|c|h|cs|php|rb|swift|kt|css|scss|less|html|vue|svelte|json|ya?ml|toml|xml|sql|sh|zsh|bash|bat|ps1|md|log|lock|env|conf|ini|map)\b/gi,
      " "
    )
    .replace(
      /\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w*\([^)\n]*\)|(?:\.[A-Za-z_]\w*){2,}|::[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*|->[A-Za-z_]\w*)/g,
      " "
    )
    .replace(/\b[A-Za-z_]\w*\.[A-Za-z_]\w*\(/g, " ")
    .replace(/#[0-9a-fA-F]{3,8}\b/g, " ")
    .replace(/\b\d+(?:px|rem|em|vh|vw|ms)\b/gi, " ")
    .replace(/\b[0-9a-f]{16,}\b/gi, " ")
    .replace(/&#x[0-9a-fA-F]+;|&#\d+;|&(?:amp|lt|gt|quot|apos|nbsp);/gi, " ")
    .replace(CHAT_PLACEHOLDER_RE, " ");

  const lines = stripped.split(/\r?\n/);
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length === 0) return "";
  let codeLineCount = 0;
  const keptLines: string[] = [];
  for (const line of nonEmptyLines) {
    if (isLikelyCodeLine(line)) {
      codeLineCount += 1;
    } else {
      keptLines.push(line);
    }
  }
  if (nonEmptyLines.length >= 3 && codeLineCount / nonEmptyLines.length >= 0.4) {
    return "";
  }
  return keptLines.join("\n");
}

export function computeLongestStreak(sortedDates: string[]): number {
  if (sortedDates.length === 0) return 0;
  let best = 1;
  let cur = 1;
  for (let i = 1; i < sortedDates.length; i += 1) {
    const prev = Date.parse(`${sortedDates[i - 1]}T00:00:00Z`);
    const next = Date.parse(`${sortedDates[i]}T00:00:00Z`);
    const diffDays = Math.round((next - prev) / 86400000);
    if (diffDays === 1) {
      cur += 1;
      if (cur > best) best = cur;
    } else if (diffDays > 1) {
      cur = 1;
    }
  }
  return best;
}

function isAsciiWordStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiWordBody(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45
  );
}

function isCjkChar(code: number): boolean {
  return code >= 0x4e00 && code <= 0x9fa5;
}

interface KeywordEntry {
  word: string;
  count: number;
}

function compareKeywordMin(a: KeywordEntry, b: KeywordEntry): number {
  if (a.count !== b.count) return a.count - b.count;
  // Tie-break opposite of final descending order: larger lexicographical word is evicted first.
  return b.word.localeCompare(a.word);
}

/**
 * 固定容量最小堆选出 Top-K 高频关键词，将排序阶段从 O(V log V) 降为 O(V log K)。
 */
function selectTopKKeywords(freq: Map<string, number>, k: number): KeywordEntry[] {
  if (k <= 0 || freq.size === 0) return [];
  const heap: KeywordEntry[] = [];

  const siftUp = (idx: number) => {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const cur = heap[i];
      const par = heap[parent];
      if (!cur || !par || compareKeywordMin(cur, par) >= 0) break;
      heap[i] = par;
      heap[parent] = cur;
      i = parent;
    }
  };

  const siftDown = (idx: number) => {
    let i = idx;
    const n = heap.length;
    for (;;) {
      let smallest = i;
      const left = i * 2 + 1;
      const right = left + 1;
      const leftItem = left < n ? heap[left] : undefined;
      const smallestAfterLeft = heap[smallest];
      if (leftItem && smallestAfterLeft && compareKeywordMin(leftItem, smallestAfterLeft) < 0) {
        smallest = left;
      }
      const rightItem = right < n ? heap[right] : undefined;
      const smallestAfterRight = heap[smallest];
      if (rightItem && smallestAfterRight && compareKeywordMin(rightItem, smallestAfterRight) < 0) {
        smallest = right;
      }
      if (smallest === i) break;
      const cur = heap[i];
      const next = heap[smallest];
      if (!cur || !next) break;
      heap[i] = next;
      heap[smallest] = cur;
      i = smallest;
    }
  };

  for (const [word, count] of freq) {
    if (count < 1) continue;
    const candidate: KeywordEntry = { word, count };
    if (heap.length < k) {
      heap.push(candidate);
      siftUp(heap.length - 1);
    } else if (heap[0] && compareKeywordMin(candidate, heap[0]) > 0) {
      heap[0] = candidate;
      siftDown(0);
    }
  }

  return heap.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));
}

/**
 * 单遍字符扫描 + 最小堆 Top-K 关键词提取：
 * 消除每条消息的多次正则全局匹配数组分配与 O(V log V) 全量词表排序。
 */
export function extractKeywordsFromTexts(
  texts: Iterable<string>,
  limit = 18
): Array<{ word: string; count: number }> {
  const freq = new Map<string, number>();
  const seenInChunk = new Set<string>();

  for (const rawText of texts) {
    if (!rawText) continue;
    const cleanText = sanitizeChatTextForKeywords(rawText);
    if (!cleanText) continue;

    const len = cleanText.length;
    let i = 0;
    while (i < len) {
      const code = cleanText.charCodeAt(i);
      if (code === 91) {
        const searchEnd = Math.min(len, i + 26);
        let closeIdx = -1;
        for (let k = i + 1; k < searchEnd; k += 1) {
          const ch = cleanText.charCodeAt(k);
          if (ch === 93) {
            closeIdx = k;
            break;
          }
          if (ch === 91 || ch === 10 || ch === 13) break;
        }
        if (closeIdx > i + 1) {
          const emojiToken = resolveBracketEmojiToken(cleanText.slice(i + 1, closeIdx));
          if (emojiToken) {
            freq.set(emojiToken, (freq.get(emojiToken) ?? 0) + 1);
            i = closeIdx + 1;
            continue;
          }
        }
      }

      if (code === 47 && cleanText.charCodeAt(i + 1) === 58) {
        const legacyMatch = matchLegacyEmojiAt(cleanText, i);
        if (legacyMatch) {
          freq.set(legacyMatch.token, (freq.get(legacyMatch.token) ?? 0) + 1);
          i += legacyMatch.length;
          continue;
        }
      }

      if (isAsciiWordStart(code)) {
        let j = i + 1;
        while (j < len && isAsciiWordBody(cleanText.charCodeAt(j))) j += 1;
        if (j - i >= 3) {
          const tok = cleanText.slice(i, j);
          const lower = tok.toLowerCase();
          if (
            !tok.includes("_") &&
            !CODE_CSS_PREFIX_RE.test(lower) &&
            !STOP_WORDS.has(lower)
          ) {
            freq.set(tok, (freq.get(tok) ?? 0) + 1);
          }
        }
        i = j;
        continue;
      }

      if (isCjkChar(code)) {
        let j = i + 1;
        while (j < len && isCjkChar(cleanText.charCodeAt(j))) j += 1;
        const chunkLen = j - i;
        if (chunkLen >= 2) {
          if (chunkLen <= 4) {
            const chunk = cleanText.slice(i, j);
            if (!STOP_WORDS.has(chunk)) {
              freq.set(chunk, (freq.get(chunk) ?? 0) + 1);
            }
          } else {
            seenInChunk.clear();
            for (let p = i; p <= j - 2; p += 1) {
              const c0 = cleanText[p] ?? "";
              const c1 = cleanText[p + 1] ?? "";
              if (!c0 || !c1 || STOP_WORDS.has(c0) || STOP_WORDS.has(c1)) continue;
              const gram = cleanText.slice(p, p + 2);
              if (STOP_WORDS.has(gram) || seenInChunk.has(gram)) continue;
              seenInChunk.add(gram);
              freq.set(gram, (freq.get(gram) ?? 0) + 1);
            }
          }
        }
        i = j;
        continue;
      }

      i += 1;
    }
  }

  return selectTopKKeywords(freq, limit);
}
