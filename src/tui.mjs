// Pure pieces of `quantisnow terminal`: text width, styled segments, the
// pane layout tree, the braille chart and number formatting. No I/O, so it
// is all covered by test/tui.test.mjs.

// ---- Styles ----

export const S = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  inverse: "\x1b[7m",
  under: "\x1b[4m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  amber: "\x1b[38;5;214m",
  orange: "\x1b[38;5;208m",
  bgBar: "\x1b[48;5;236m",
  bgSel: "\x1b[48;5;24m",
  bgWarn: "\x1b[48;5;94m",
  bgAmber: "\x1b[48;5;214m\x1b[30m",
};

// ---- Width ----

// Columns a code point takes in a terminal: 0 for combining marks and
// zero-width characters, 2 for East Asian wide and most emoji, 1 otherwise.
export function charWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfe0f || (cp >= 0x20d0 && cp <= 0x20ff)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2;
  return 1;
}

export function textWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(ch.codePointAt(0));
  return w;
}

// Cuts plain text to at most `w` columns, ending in "~" when it was cut.
export function clip(s, w) {
  s = String(s ?? "").replace(/[\r\n\t]+/g, " ");
  if (w <= 0) return "";
  if (textWidth(s) <= w) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0));
    if (used + cw > w - 1) break;
    out += ch;
    used += cw;
  }
  return out + "~";
}

export function pad(s, w, align = "left") {
  const c = clip(s, w);
  const gap = Math.max(0, w - textWidth(c));
  return align === "right" ? " ".repeat(gap) + c : c + " ".repeat(gap);
}

// A line is a list of [text, style] segments. fit() turns one into a string of
// exactly `w` columns with its styles, cutting or padding as needed, and
// fills the rest with `fill` style.
export function fit(segs, w, fill = "") {
  let out = "";
  let used = 0;
  for (const [text, style = ""] of segs) {
    if (used >= w) break;
    const room = w - used;
    let t = String(text ?? "").replace(/[\r\n\t]+/g, " ");
    if (textWidth(t) > room) t = clip(t, room);
    if (!t) continue;
    out += (style ? style : "") + t + (style ? S.reset + fill : "");
    used += textWidth(t);
  }
  if (used < w) out += fill + " ".repeat(w - used) + (fill ? S.reset : "");
  else if (fill) out += S.reset;
  return fill ? fill + out : out;
}

// Word wrap for plain text into lines of at most `w` columns.
export function wrap(text, w) {
  const out = [];
  if (w <= 0) return out;
  for (const para of String(text ?? "").split(/\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = "";
    for (let word of words) {
      while (textWidth(word) > w) {
        if (line) {
          out.push(line);
          line = "";
        }
        out.push(clip(word, w).replace(/~$/, ""));
        word = [...word].slice(w - 1).join("");
      }
      if (!line) line = word;
      else if (textWidth(line) + 1 + textWidth(word) <= w) line += " " + word;
      else {
        out.push(line);
        line = word;
      }
    }
    out.push(line);
  }
  return out;
}

// ---- Layout tree ----
//
// A layout is a tree: a split {split: "h" | "v", sizes: [weights], children}
// or a pane {id, kind, ...config}. "h" puts children side by side, "v" stacks
// them. Sizes are relative weights, so a saved layout fills any terminal.

export const PANES = {
  news: { title: "News", code: "N" },
  story: { title: "Story", code: "CN" },
  quote: { title: "Quote", code: "Q" },
  chart: { title: "Chart", code: "GP" },
  watchlist: { title: "Watchlist", code: "W" },
  movers: { title: "Movers", code: "MOV" },
  halts: { title: "Trading halts", code: "HALT" },
  sectors: { title: "Sectors", code: "SECT" },
  crypto: { title: "Crypto", code: "CRY" },
  signals: { title: "Data signals", code: "SIG" },
};

export const CODES = Object.fromEntries(Object.entries(PANES).map(([k, v]) => [v.code, k]));

export const NEWS_FEEDS = [
  ["all-insights", "All news"],
  ["prs", "Press releases"],
  ["sec", "SEC filings"],
  ["analyst-ratings", "Analyst ratings"],
  ["insider-trading", "Insider trades"],
  ["insider-trading-purchases", "Insider buys"],
  ["large-ownership", "13D/13G stakes"],
  ["fda", "FDA"],
  ["offerings", "Offerings"],
  ["financials", "Earnings"],
  ["leadership-updates", "Leadership"],
];

export const DEFAULT_WATCHLIST = ["SPY", "QQQ", "IWM", "AAPL", "NVDA", "MSFT", "AMZN", "TSLA", "META", "GOOGL"];

let seq = 0;
export function paneId() {
  seq += 1;
  return `p${seq}`;
}

function pane(kind, config = {}) {
  return { id: paneId(), kind, ...config };
}
function h(sizes, ...children) {
  return { split: "h", sizes, children };
}
function v(sizes, ...children) {
  return { split: "v", sizes, children };
}

export function presetTabs() {
  return [
    {
      name: "Main",
      root: v(
        [62, 38],
        h([38, 34, 28], pane("news", { feed: "all-insights" }), pane("story"), v([40, 60], pane("quote"), pane("chart", { range: "1M" }))),
        h([38, 22, 20, 20], pane("news", { feed: "sec" }), pane("movers"), pane("watchlist", { tickers: [...DEFAULT_WATCHLIST] }), pane("halts")),
      ),
    },
    {
      name: "Stock",
      root: h(
        [32, 68],
        v([40, 60], pane("quote"), pane("signals")),
        v([45, 55], pane("chart", { range: "1Y" }), h([50, 50], pane("news", { feed: "all-insights", linked: true }), pane("story"))),
      ),
    },
    {
      name: "Wires",
      root: v(
        [50, 50],
        h([34, 33, 33], pane("news", { feed: "prs" }), pane("news", { feed: "sec" }), pane("news", { feed: "analyst-ratings" })),
        h([34, 33, 17, 16], pane("news", { feed: "insider-trading" }), pane("news", { feed: "fda" }), pane("sectors"), pane("crypto")),
      ),
    },
  ];
}

// Splits `total` cells by weights, every part at least `min` when it fits.
export function splitSizes(total, weights, min = 3) {
  const n = weights.length;
  const sum = weights.reduce((a, b) => a + Math.max(0, b), 0) || n;
  const raw = weights.map((wt) => (Math.max(0, wt) / sum) * total);
  const out = raw.map((r) => Math.floor(r));
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0; k++, left--) out[order[k % n][1]] += 1;
  if (total >= min * n) {
    for (let i = 0; i < n; i++) {
      while (out[i] < min) {
        const j = out.indexOf(Math.max(...out));
        if (out[j] <= min) break;
        out[j] -= 1;
        out[i] += 1;
      }
    }
  }
  return out;
}

// Every pane with its rectangle: [{pane, x, y, w, h, path}]. `path` is the
// child indexes from the root, used to resize a pane's split.
export function placePanes(node, x, y, w, h, path = []) {
  if (!node.split) return [{ pane: node, x, y, w, h, path }];
  const horizontal = node.split === "h";
  const parts = splitSizes(horizontal ? w : h, node.sizes, horizontal ? 12 : 4);
  const out = [];
  let at = horizontal ? x : y;
  node.children.forEach((child, i) => {
    const size = parts[i];
    out.push(...(horizontal ? placePanes(child, at, y, size, h, [...path, i]) : placePanes(child, x, at, w, size, [...path, i])));
    at += size;
  });
  return out;
}

export function nodeAt(root, path) {
  let n = root;
  for (const i of path) n = n.children[i];
  return n;
}

// Grows (or shrinks, with a negative step) the pane at `path` along the
// nearest split in direction `dir` ("h" or "v"). Returns true if it changed.
export function resizePane(root, path, dir, step) {
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const parent = nodeAt(root, path.slice(0, depth));
    if (parent.split !== dir) continue;
    const i = path[depth];
    const j = i + 1 < parent.sizes.length ? i + 1 : i - 1;
    if (j < 0) return false;
    const total = parent.sizes.reduce((a, b) => a + b, 0);
    const delta = (total * step) / 100;
    if (parent.sizes[i] + delta < total * 0.08 || parent.sizes[j] - delta < total * 0.08) return false;
    parent.sizes[i] += delta;
    parent.sizes[j] -= delta;
    return true;
  }
  return false;
}

// Splits the pane at `path` in two, the new pane after it.
export function splitPane(root, path, dir, newPane) {
  const target = nodeAt(root, path);
  const replacement = { split: dir, sizes: [50, 50], children: [target, newPane] };
  if (!path.length) return replacement;
  const parent = nodeAt(root, path.slice(0, -1));
  parent.children[path[path.length - 1]] = replacement;
  return root;
}

// Removes the pane at `path`; its sibling takes the space. Never removes the
// last pane.
export function closePane(root, path) {
  if (!path.length) return root;
  const parent = nodeAt(root, path.slice(0, -1));
  const i = path[path.length - 1];
  parent.children.splice(i, 1);
  parent.sizes.splice(i, 1);
  if (parent.children.length === 1) {
    const only = parent.children[0];
    if (path.length === 1) return only;
    const grand = nodeAt(root, path.slice(0, -2));
    grand.children[path[path.length - 2]] = only;
  }
  return root;
}

export function validLayout(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 12) return false;
  if (node.split) {
    return (
      (node.split === "h" || node.split === "v") &&
      Array.isArray(node.children) &&
      Array.isArray(node.sizes) &&
      node.children.length >= 2 &&
      node.children.length === node.sizes.length &&
      node.sizes.every((s) => typeof s === "number" && s > 0) &&
      node.children.every((c) => validLayout(c, depth + 1))
    );
  }
  return typeof node.kind === "string" && node.kind in PANES;
}

// Pane ids are reassigned on load so they never collide.
export function reId(node) {
  if (node.split) node.children.forEach(reId);
  else node.id = paneId();
  return node;
}

// The neighbour of a rectangle in a direction, by overlap then distance.
export function neighbour(rects, from, dir) {
  const cx = from.x + from.w / 2;
  const cy = from.y + from.h / 2;
  let best = null;
  let bestScore = Infinity;
  for (const r of rects) {
    if (r === from) continue;
    let ok;
    if (dir === "left") ok = r.x + r.w <= from.x;
    else if (dir === "right") ok = r.x >= from.x + from.w;
    else if (dir === "up") ok = r.y + r.h <= from.y;
    else ok = r.y >= from.y + from.h;
    if (!ok) continue;
    const rx = r.x + r.w / 2;
    const ry = r.y + r.h / 2;
    const overlap =
      dir === "left" || dir === "right"
        ? Math.min(r.y + r.h, from.y + from.h) - Math.max(r.y, from.y)
        : Math.min(r.x + r.w, from.x + from.w) - Math.max(r.x, from.x);
    const score = (overlap > 0 ? 0 : 10000) + Math.abs(rx - cx) + Math.abs(ry - cy) * 2;
    if (score < bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best;
}

// ---- Chart ----

// A line chart in braille: each character cell holds 2x4 dots. Returns
// `rows` strings of `cols` characters, top row first.
export function brailleChart(values, cols, rows, lo, hi) {
  const lines = Array.from({ length: rows }, () => new Array(cols).fill(0));
  const pts = values.filter((n) => Number.isFinite(n));
  if (pts.length < 2 || cols < 1 || rows < 1) return lines.map((l) => l.map(() => " ").join(""));
  const min = lo ?? Math.min(...pts);
  const max = hi ?? Math.max(...pts);
  const span = max - min || 1;
  const W = cols * 2;
  const H = rows * 4;
  const yOf = (val) => Math.max(0, Math.min(H - 1, Math.round((1 - (val - min) / span) * (H - 1))));
  const DOT = [
    [0x01, 0x08],
    [0x02, 0x10],
    [0x04, 0x20],
    [0x40, 0x80],
  ];
  const set = (x, y) => {
    lines[Math.floor(y / 4)][Math.floor(x / 2)] |= DOT[y % 4][x % 2];
  };
  let prev = null;
  for (let x = 0; x < W; x++) {
    const idx = (x / (W - 1)) * (pts.length - 1);
    const a = Math.floor(idx);
    const b = Math.min(pts.length - 1, a + 1);
    const val = pts[a] + (pts[b] - pts[a]) * (idx - a);
    const y = yOf(val);
    if (prev === null) set(x, y);
    else for (let yy = Math.min(prev, y); yy <= Math.max(prev, y); yy++) set(x, yy);
    prev = y;
  }
  return lines.map((l) => l.map((m) => (m ? String.fromCharCode(0x2800 + m) : " ")).join(""));
}

const SPARK = "▁▂▃▄▅▆▇█";
export function spark(values, w) {
  const pts = values.filter((n) => Number.isFinite(n));
  if (pts.length < 2 || w < 1) return "";
  const out = [];
  const min = Math.min(...pts);
  const span = Math.max(...pts) - min || 1;
  for (let i = 0; i < w; i++) {
    const val = pts[Math.round((i / Math.max(1, w - 1)) * (pts.length - 1))];
    out.push(SPARK[Math.round(((val - min) / span) * (SPARK.length - 1))]);
  }
  return out.join("");
}

// ---- Numbers and time ----

export function price(n) {
  if (!Number.isFinite(n)) return "-";
  if (Math.abs(n) >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
  if (Math.abs(n) >= 1) return n.toFixed(2);
  return n.toPrecision(3);
}

export function pct(n, digits = 2) {
  if (!Number.isFinite(n)) return "-";
  return `${n > 0 ? "+" : ""}${n.toFixed(digits)}%`;
}

export function big(n) {
  if (!Number.isFinite(n)) return "-";
  const a = Math.abs(n);
  if (a >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

export function tone(n) {
  return n > 0 ? S.green : n < 0 ? S.red : S.gray;
}

const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const ET_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "numeric", hour12: false });

export function etClock(ms) {
  return ET.format(new Date(ms)).replace(/^24/, "00");
}

// Feed times come as "2026-11-29 20:34:00.000000", UTC with no zone.
export function parseTime(s) {
  if (typeof s === "number") return s;
  const str = String(s ?? "");
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(str)) return Date.parse(str);
  return Date.parse(`${str.replace(" ", "T").replace(/(\.\d{3})\d+$/, "$1")}Z`);
}

// HH:MM for today's stories, "Nov 28" for older ones, in New York time.
export function stamp(iso, now = Date.now()) {
  const t = parseTime(iso);
  if (!Number.isFinite(t)) return "";
  if (ET_DAY.format(new Date(t)) === ET_DAY.format(new Date(now))) return etClock(t).slice(0, 5);
  return ET_DAY.format(new Date(t));
}

// Regular hours only, weekdays; holidays are not known here, so this is the
// clock's label, not a trading calendar.
export function session(ms) {
  const parts = Object.fromEntries(ET_PARTS.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const day = parts.weekday;
  const mins = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  if (day === "Sat" || day === "Sun") return "closed";
  if (mins >= 240 && mins < 570) return "pre-market";
  if (mins >= 570 && mins < 960) return "open";
  if (mins >= 960 && mins < 1200) return "after hours";
  return "closed";
}

export function countdown(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function delayText(seconds) {
  if (!seconds) return "";
  if (seconds < 120) return `${seconds}s`;
  return `${Math.round(seconds / 60)} min`;
}

// Source label for a story, the same buckets as the site's feed.
const PR = new Set([1, 2, 3, 4, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23, 24, 25, 26]);
export function source(parser, category) {
  if ([15, 16, 22, 60].includes(category)) return ["INSIDER", S.magenta];
  if ([23, 24].includes(category)) return ["13D/G", S.cyan];
  if (PR.has(parser)) return ["PR", S.green];
  if (parser === 5 || parser === 7) return ["FDA", S.orange];
  if (parser === 6) return ["SEC", S.cyan];
  if (parser >= 8 && parser <= 11) return ["ANALYST", S.blue];
  return ["NEWS", S.gray];
}

export const TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;

// What a line typed at the command line means: a pane code, a ticker, a
// ticker followed by a pane code, or a named command.
export function parseCommand(input) {
  const words = String(input).trim().toUpperCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const [a, b] = words;
  if (["HELP", "?", "H"].includes(a)) return { cmd: "help" };
  if (["QUIT", "EXIT"].includes(a)) return { cmd: "quit" };
  if (a === "RESET") return { cmd: "reset" };
  if (/^[1-9]$/.test(a)) return { cmd: "tab", tab: Number(a) - 1 };
  if (a in CODES && !b) return { cmd: "pane", kind: CODES[a] };
  if (TICKER_RE.test(a)) return { cmd: "ticker", ticker: a, kind: b && b in CODES ? CODES[b] : null };
  return { cmd: "unknown", text: words.join(" ") };
}
