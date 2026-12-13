export interface WeChatEmojiDef {
  id: string;
  code: string;
  unicode?: string;
  aliases?: string[];
  legacy?: string[];
}

export interface WeChatEmojiEntry {
  id: string;
  code: string;
  src: string;
  unicode?: string;
}

export const WECHAT_EMOJI_DEFS: readonly WeChatEmojiDef[] = [
  { id: "001", code: "微笑", unicode: "🙂", aliases: ["Smile"], legacy: ["/::)"] },
  { id: "002", code: "撇嘴", unicode: "😟", aliases: ["Grimace"], legacy: ["/::~"] },
  { id: "003", code: "色", unicode: "😍", aliases: ["Drool"], legacy: ["/::B"] },
  { id: "004", code: "发呆", unicode: "😦", aliases: ["Scowl", "發呆"], legacy: ["/::|"] },
  { id: "005", code: "得意", unicode: "😎", aliases: ["CoolGuy"], legacy: ["/:8-)"] },
  { id: "006", code: "流泪", unicode: "😭", aliases: ["Sob", "流淚"], legacy: ["/::<"] },
  { id: "007", code: "害羞", unicode: "😊", aliases: ["Shy"], legacy: ["/::$"] },
  { id: "008", code: "闭嘴", unicode: "🤐", aliases: ["Silent", "閉嘴"], legacy: ["/::X"] },
  { id: "009", code: "睡", unicode: "😪", aliases: ["Sleep", "睡觉", "睡覺"], legacy: ["/::Z"] },
  { id: "010", code: "大哭", unicode: "😢", aliases: ["Cry"], legacy: ["/::'("] },
  { id: "011", code: "尴尬", unicode: "尷", aliases: ["Awkward", "尷尬"], legacy: ["/::-|"] },
  { id: "012", code: "发怒", unicode: "😡", aliases: ["Angry", "發怒"], legacy: ["/::@"] },
  { id: "013", code: "调皮", unicode: "😛", aliases: ["Tongue", "調皮"], legacy: ["/::P"] },
  { id: "014", code: "呲牙", unicode: "😁", aliases: ["Grin"], legacy: ["/::D"] },
  { id: "015", code: "惊讶", unicode: "😲", aliases: ["Surprise", "驚訝"], legacy: ["/::O"] },
  { id: "016", code: "难过", unicode: "🙁", aliases: ["Frown", "難過"], legacy: ["/::("] },
  { id: "017", code: "囧", aliases: ["Jiong", "Bleh"], legacy: ["/:--b"] },
  { id: "018", code: "抓狂", unicode: "😫", aliases: ["Scream", "Crazy", "疯了", "瘋了"], legacy: ["/::Q"] },
  { id: "019", code: "吐", unicode: "🤮", aliases: ["Puke"], legacy: ["/::T"] },
  { id: "020", code: "偷笑", unicode: "🤭", aliases: ["Chuckle"], legacy: ["/:,@P"] },
  { id: "021", code: "愉快", unicode: "😊", aliases: ["Joyful", "可爱", "可愛"], legacy: ["/:,@-D"] },
  { id: "022", code: "白眼", unicode: "🙄", aliases: ["Slight"], legacy: ["/::d"] },
  { id: "023", code: "傲慢", unicode: "😕", aliases: ["Smug", "Arrogant"], legacy: ["/:,@o"] },
  { id: "024", code: "困", unicode: "😪", aliases: ["Drowsy", "睏"], legacy: ["/:|-)"] },
  { id: "025", code: "惊恐", unicode: "😨", aliases: ["Panic", "驚恐"], legacy: ["/::!"] },
  { id: "026", code: "憨笑", unicode: "😀", aliases: ["Laugh", "Grinning"], legacy: ["/::>"] },
  { id: "027", code: "悠闲", unicode: "🚬", aliases: ["Commando", "Leisure", "悠閒"], legacy: ["/::,@"] },
  { id: "028", code: "咒骂", unicode: "🤬", aliases: ["Scold", "咒罵"], legacy: ["/:::-S", "/::-S"] },
  { id: "029", code: "疑问", aliases: ["Question", "Doubt", "Huh", "疑問"], legacy: ["/:?"] },
  { id: "030", code: "嘘", unicode: "🤫", aliases: ["Shhh", "噓"], legacy: ["/:,@x"] },
  { id: "031", code: "晕", unicode: "😵", aliases: ["Dizzy", "暈"], legacy: ["/:,@@"] },
  { id: "032", code: "衰", unicode: "😢", aliases: ["Toasted", "Unlucky"], legacy: ["/:,@!"] },
  { id: "033", code: "骷髅", unicode: "💀", aliases: ["Skull", "骷髏"], legacy: ["/:!!!"] },
  { id: "034", code: "敲打", unicode: "🤕", aliases: ["Hammer"], legacy: ["/:xx"] },
  { id: "035", code: "再见", unicode: "👋", aliases: ["Wave", "Bye", "再見"], legacy: ["/:bye"] },
  { id: "036", code: "擦汗", unicode: "😅", aliases: ["Relief", "WipeSweat", "冷汗", "流汗"], legacy: ["/:wipe", "/::L"] },
  { id: "037", code: "抠鼻", aliases: ["NosePick", "摳鼻"], legacy: ["/:dig"] },
  { id: "038", code: "鼓掌", unicode: "👏", aliases: ["Clap"], legacy: ["/:handclap"] },
  { id: "039", code: "坏笑", unicode: "😬", aliases: ["Trick", "壞笑"], legacy: ["/:B-)"] },
  {
    id: "040",
    code: "右哼哼",
    unicode: "😤",
    aliases: ["Bah！R", "Bah!R", "BahR", "左哼哼", "Bah！L", "Bah!L", "BahL"],
    legacy: ["/:@>", "/:<@"],
  },
  { id: "041", code: "鄙视", aliases: ["Pooh-pooh", "PoohPooh", "Despise", "鄙視"], legacy: ["/:>-|"] },
  { id: "042", code: "委屈", unicode: "🙁", aliases: ["Shrunken", "Wronged"], legacy: ["/:P-("] },
  { id: "043", code: "快哭了", unicode: "😥", aliases: ["TearingUp", "AboutToCry"], legacy: ["/::'|"] },
  { id: "044", code: "阴险", unicode: "😏", aliases: ["Sly", "陰險"], legacy: ["/:X-)"] },
  { id: "045", code: "亲亲", unicode: "😚", aliases: ["Kiss", "親親", "飞吻", "飛吻"], legacy: ["/::*", "/:showlove"] },
  { id: "046", code: "可怜", unicode: "🥺", aliases: ["Whimper", "Pitiful", "可憐"], legacy: ["/:8*"] },
  { id: "047", code: "笑脸", unicode: "😄", aliases: ["Happy", "Smiling", "笑臉"] },
  { id: "048", code: "生病", unicode: "😷", aliases: ["Sick"] },
  { id: "049", code: "脸红", unicode: "😳", aliases: ["Flushed", "Blush", "臉紅"] },
  { id: "050", code: "破涕为笑", unicode: "😂", aliases: ["Lol", "LOL", "Joy", "破涕為笑"] },
  { id: "051", code: "恐惧", unicode: "😱", aliases: ["Terror", "Fear", "恐懼"] },
  { id: "052", code: "失望", unicode: "😔", aliases: ["Let Down", "LetDown", "Disappointed"] },
  { id: "053", code: "无语", unicode: "😒", aliases: ["Duh", "Speechless", "無語"] },
  { id: "054", code: "嘿哈", aliases: ["Hey"] },
  { id: "055", code: "捂脸", aliases: ["Facepalm", "捂臉"] },
  { id: "056", code: "奸笑", aliases: ["Smirk"] },
  { id: "057", code: "机智", aliases: ["Smart", "機智"] },
  { id: "058", code: "皱眉", unicode: "🥺", aliases: ["Concerned", "Frowning", "皺眉"] },
  { id: "059", code: "耶", unicode: "✌️", aliases: ["Yeah!", "Yeah"] },
  { id: "060", code: "吃瓜", aliases: ["Onlooker"] },
  { id: "061", code: "加油", aliases: ["GoForIt", "KeepFighting"] },
  { id: "062", code: "汗", unicode: "😓", aliases: ["Sweats", "Sweat"] },
  { id: "063", code: "天啊", unicode: "😲", aliases: ["OMG", "Omg", "MyGod"] },
  { id: "064", code: "emm", aliases: ["Emm", "EMM"] },
  { id: "065", code: "社会社会", aliases: ["Respect", "Social", "社會社會"] },
  { id: "066", code: "旺柴", unicode: "🐶", aliases: ["Doge", "狗头", "狗頭"] },
  { id: "067", code: "好的", unicode: "👌", aliases: ["NoProb", "GotIt"] },
  { id: "068", code: "打脸", unicode: "🤕", aliases: ["MyBad", "Slap", "打臉"] },
  { id: "069", code: "哇", unicode: "🤩", aliases: ["Wow"] },
  { id: "070", code: "翻白眼", unicode: "🙄", aliases: ["Boring", "EyeRoll"] },
  { id: "071", code: "666", aliases: ["Awesome"] },
  { id: "072", code: "让我看看", aliases: ["LetMeSee", "讓我看看"] },
  { id: "073", code: "叹气", aliases: ["Sigh", "嘆氣"] },
  { id: "074", code: "苦涩", aliases: ["Hurt", "Bitter", "苦澀"] },
  { id: "075", code: "裂开", aliases: ["Broken", "Crack", "裂開"] },
  { id: "076", code: "嘴唇", unicode: "👄", aliases: ["Lips", "示爱", "示愛"], legacy: ["/:love"] },
  { id: "077", code: "爱心", unicode: "❤️", aliases: ["Heart", "愛心"], legacy: ["/:heart"] },
  { id: "078", code: "心碎", unicode: "💔", aliases: ["BrokenHeart"], legacy: ["/:break"] },
  { id: "079", code: "拥抱", unicode: "🤗", aliases: ["Hug", "擁抱", "抱抱"], legacy: ["/:hug"] },
  { id: "080", code: "强", unicode: "👍", aliases: ["ThumbsUp", "Strong", "強"], legacy: ["/:strong"] },
  { id: "081", code: "弱", unicode: "👎", aliases: ["ThumbsDown", "Weak"], legacy: ["/:weak"] },
  { id: "082", code: "握手", unicode: "🤝", aliases: ["Shake", "Handshake"], legacy: ["/:share"] },
  { id: "083", code: "胜利", unicode: "✌️", aliases: ["Peace", "Victory", "勝利"], legacy: ["/:v"] },
  { id: "084", code: "抱拳", unicode: "🙏", aliases: ["Fight", "Salute", "敬礼", "敬禮"], legacy: ["/:@)"] },
  { id: "085", code: "勾引", aliases: ["Beckon"], legacy: ["/:jj"] },
  { id: "086", code: "拳头", unicode: "✊", aliases: ["Fist", "拳頭", "差劲", "差勁"], legacy: ["/:@@", "/:bad"] },
  { id: "087", code: "OK", unicode: "👌", aliases: ["Ok", "ok"], legacy: ["/:ok"] },
  { id: "088", code: "合十", unicode: "🙏", aliases: ["Worship", "Pray", "FoldedHands"] },
  { id: "089", code: "啤酒", unicode: "🍺", aliases: ["Beer"], legacy: ["/:beer"] },
  { id: "090", code: "咖啡", unicode: "☕", aliases: ["Coffee"], legacy: ["/:coffee"] },
  { id: "091", code: "蛋糕", unicode: "🍰", aliases: ["Cake"], legacy: ["/:cake"] },
  { id: "092", code: "玫瑰", unicode: "🌹", aliases: ["Rose"], legacy: ["/:rose"] },
  { id: "093", code: "凋谢", unicode: "🥀", aliases: ["Wilt", "凋謝"], legacy: ["/:fade"] },
  { id: "094", code: "菜刀", unicode: "🔪", aliases: ["Cleaver"], legacy: ["/:pd"] },
  { id: "095", code: "炸弹", unicode: "💣", aliases: ["Bomb", "炸彈"], legacy: ["/:bome"] },
  { id: "096", code: "便便", unicode: "💩", aliases: ["Poop"], legacy: ["/:shit"] },
  { id: "097", code: "月亮", unicode: "🌙", aliases: ["Moon"], legacy: ["/:moon"] },
  { id: "098", code: "太阳", unicode: "☀️", aliases: ["Sun", "太陽"], legacy: ["/:sun"] },
  { id: "099", code: "庆祝", unicode: "🎉", aliases: ["Party", "Celebrate", "慶祝"] },
  { id: "100", code: "礼物", unicode: "🎁", aliases: ["Gift", "禮物"], legacy: ["/:gift"] },
  { id: "101", code: "红包", unicode: "🧧", aliases: ["Packet", "RedPacket", "紅包"] },
  { id: "102", code: "發", unicode: "🀄", aliases: ["Rich", "发", "发财", "發財"] },
  { id: "103", code: "福", aliases: ["Blessing", "Fu"] },
  { id: "104", code: "烟花", unicode: "🎆", aliases: ["Fireworks", "煙花"] },
  { id: "105", code: "爆竹", unicode: "🧨", aliases: ["Firecracker"] },
  { id: "106", code: "猪头", unicode: "🐷", aliases: ["Pig", "豬頭"], legacy: ["/:pig"] },
  { id: "107", code: "发抖", unicode: "🥶", aliases: ["Tremble", "發抖"], legacy: ["/:shake"] },
  { id: "108", code: "跳跳", aliases: ["Jump"], legacy: ["/:jump"] },
  { id: "109", code: "转圈", aliases: ["Twirl", "轉圈"], legacy: ["/:circle"] },
  { id: "110", code: "吐舌", unicode: "😝", aliases: ["StickingOutTongue", "TongueOut"] },
  { id: "111", code: "加油加油", aliases: ["Go", "Cheer"] },
];

const WECHAT_EMOJIS: WeChatEmojiEntry[] = WECHAT_EMOJI_DEFS.map((item) => ({
  id: item.id,
  code: item.code,
  src: `/wechat-emojis/${item.id}.png`,
  unicode: item.unicode,
}));

const BRACKET_CANONICAL_MAP = new Map<string, WeChatEmojiDef>();
const LEGACY_CANONICAL_MAP = new Map<string, WeChatEmojiDef>();
const BRACKET_ENTRY_LOOKUP = new Map<string, WeChatEmojiEntry>();
const LEGACY_ENTRY_LOOKUP = new Map<string, WeChatEmojiEntry>();
const SEARCH_VARIANTS_MAP = new Map<string, string[]>();

for (let i = 0; i < WECHAT_EMOJI_DEFS.length; i += 1) {
  const def = WECHAT_EMOJI_DEFS[i]!;
  const entry = WECHAT_EMOJIS[i]!;
  const variants = new Set<string>([`[${def.code}]`]);
  const lowerCode = def.code.toLowerCase();
  BRACKET_CANONICAL_MAP.set(lowerCode, def);
  BRACKET_ENTRY_LOOKUP.set(lowerCode, entry);

  if (def.aliases) {
    for (const alias of def.aliases) {
      const lower = alias.toLowerCase();
      if (!BRACKET_CANONICAL_MAP.has(lower)) {
        BRACKET_CANONICAL_MAP.set(lower, def);
      }
      if (!BRACKET_ENTRY_LOOKUP.has(lower)) {
        BRACKET_ENTRY_LOOKUP.set(lower, entry);
      }
      variants.add(`[${alias}]`);
    }
  }
  if (def.legacy) {
    for (const leg of def.legacy) {
      if (!LEGACY_CANONICAL_MAP.has(leg)) {
        LEGACY_CANONICAL_MAP.set(leg, def);
      }
      if (!LEGACY_ENTRY_LOOKUP.has(leg)) {
        LEGACY_ENTRY_LOOKUP.set(leg, entry);
      }
      variants.add(leg);
    }
  }
  SEARCH_VARIANTS_MAP.set(def.id, [...variants]);
}

const LEGACY_SORTED = [...LEGACY_CANONICAL_MAP.keys()].sort((a, b) => b.length - a.length);

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EMOJI_TOKEN_REGEX = new RegExp(
  `\\[([^\\[\\]\\n]{1,24})\\]|${LEGACY_SORTED.map(escapeRegExp).join("|")}`,
  "g"
);

export type WeChatTextSegment =
  | { type: "text"; text: string; start: number; end: number }
  | { type: "emoji"; raw: string; emoji: WeChatEmojiEntry; start: number; end: number };

/** Resolve a bracket inner label (without `[` `]`) to a canonical `[code]` token if recognized. */
export function resolveBracketEmojiToken(inner: string): string | null {
  const def = BRACKET_CANONICAL_MAP.get(inner.trim().toLowerCase());
  return def ? `[${def.code}]` : null;
}

/** Match a legacy WeChat emoji code starting at `offset` in `text`, returning canonical `[code]` and consumed length. */
export function matchLegacyEmojiAt(
  text: string,
  offset: number
): { token: string; length: number } | null {
  if (text.charCodeAt(offset) !== 47 || text.charCodeAt(offset + 1) !== 58) {
    return null;
  }
  for (const code of LEGACY_SORTED) {
    if (text.startsWith(code, offset)) {
      const def = LEGACY_CANONICAL_MAP.get(code);
      if (def) {
        return { token: `[${def.code}]`, length: code.length };
      }
    }
  }
  return null;
}

/** Return all bracketed and legacy text variants if `raw` is a single WeChat emoji token. */
export function getWeChatEmojiSearchVariants(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length >= 3 && trimmed.length <= 26) {
    const inner = trimmed.slice(1, -1).trim().toLowerCase();
    const def = BRACKET_CANONICAL_MAP.get(inner);
    return def ? (SEARCH_VARIANTS_MAP.get(def.id) ?? [trimmed]) : null;
  }
  const def = LEGACY_CANONICAL_MAP.get(trimmed);
  return def ? (SEARCH_VARIANTS_MAP.get(def.id) ?? [trimmed]) : null;
}

export function parseWeChatText(text: string): WeChatTextSegment[] {
  if (!text) return [];
  if (!text.includes("[") && !text.includes("/:")) {
    return [{ type: "text", text, start: 0, end: text.length }];
  }

  const segments: WeChatTextSegment[] = [];
  EMOJI_TOKEN_REGEX.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = EMOJI_TOKEN_REGEX.exec(text)) !== null) {
    const raw = match[0];
    const bracketInner = match[1];
    const entry =
      bracketInner !== undefined
        ? BRACKET_ENTRY_LOOKUP.get(bracketInner.trim().toLowerCase())
        : LEGACY_ENTRY_LOOKUP.get(raw);

    if (!entry) continue;

    if (match.index > lastIndex) {
      segments.push({
        type: "text",
        text: text.slice(lastIndex, match.index),
        start: lastIndex,
        end: match.index,
      });
    }
    segments.push({
      type: "emoji",
      raw,
      emoji: entry,
      start: match.index,
      end: match.index + raw.length,
    });
    lastIndex = match.index + raw.length;
  }

  if (lastIndex < text.length) {
    segments.push({
      type: "text",
      text: text.slice(lastIndex),
      start: lastIndex,
      end: text.length,
    });
  }

  return segments;
}

export function countStandaloneWeChatEmojis(segments: WeChatTextSegment[]): number {
  let count = 0;
  for (const seg of segments) {
    if (seg.type === "emoji") {
      count += 1;
    } else if (seg.text.trim().length > 0) {
      return 0;
    }
  }
  return count;
}

/** Resolve a single WeChat emoji token (e.g. `[捂脸]`, `[Facepalm]`, `/::)`) to its entry. */
export function findWeChatEmojiByToken(raw: string): WeChatEmojiEntry | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length >= 3 && trimmed.length <= 26) {
    return BRACKET_ENTRY_LOOKUP.get(trimmed.slice(1, -1).trim().toLowerCase()) ?? null;
  }
  return LEGACY_ENTRY_LOOKUP.get(trimmed) ?? null;
}
