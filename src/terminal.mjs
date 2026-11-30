// `quantisnow terminal`: a multi-pane market screen in the terminal. News
// wires, a story reader, quotes, charts, watchlist, movers, halts, sectors,
// crypto and data signals, tiled and resizable, driven from the keyboard.
// No dependencies: raw ANSI output, raw-mode input, fetch for data.
//
// Data comes from /api/v1/terminal/*, which applies the account's site plan:
// free accounts get the feed delay and the free feed pause, and Plus or
// Premium fields come back empty, so they show here as locked.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  CODES,
  DEFAULT_WATCHLIST,
  NEWS_FEEDS,
  PANES,
  S,
  TICKER_RE,
  big,
  brailleChart,
  clip,
  closePane,
  countdown,
  delayText,
  etClock,
  fit,
  neighbour,
  nodeAt,
  pad,
  paneId,
  parseCommand,
  pct,
  placePanes,
  presetTabs,
  price,
  reId,
  resizePane,
  session,
  source,
  spark,
  splitPane,
  stamp,
  textWidth,
  tone,
  validLayout,
  wrap,
} from "./tui.mjs";

const TAPE = ["SPY", "QQQ", "DIA", "IWM"];
const IMPACT_STEPS = [null, 3, 4, 5];
const ESC = "\x1b";

// Locked values: a blurred bar in place of the number or text.
const LOCKED = Symbol("locked");
const BLUR = S.gray + S.dim;
const blur = (n) => "░".repeat(Math.max(1, n));
const sentTone = (n) => (n > 3 ? S.green : n < 3 ? S.red : S.gray);
const sentWord = (n) => (n >= 5 ? "Very positive" : n === 4 ? "Positive" : n === 3 ? "Neutral" : n === 2 ? "Negative" : "Very negative");

export async function runTerminal(opts) {
  const app = new Terminal(opts);
  await app.start();
}

class Terminal {
  constructor({ getToken, refreshToken, ua, site, layoutPath, dump, dumpSize, color }) {
    this.getToken = getToken;
    this.refreshToken = refreshToken;
    this.ua = ua;
    this.site = site;
    this.api = `${site}/api/v1/terminal`;
    this.layoutPath = layoutPath;
    this.dump = dump;
    this.dumpSize = dumpSize;
    this.color = color;
    this.cache = new Map();
    this.ui = new Map();
    this.prev = [];
    this.cmd = null;
    this.message = null;
    this.help = false;
    this.fatal = null;
    this.me = null;
    this.story = null;
    this.tapeShift = 0;
    this.renderQueued = false;
    this.lastClick = null;
    this.load();
  }

  // ---- Saved layout ----

  load() {
    let saved = null;
    try {
      saved = JSON.parse(readFileSync(this.layoutPath, "utf8"));
    } catch {
      /* first run */
    }
    const tabs = Array.isArray(saved?.tabs) ? saved.tabs.filter((t) => t && typeof t.name === "string" && validLayout(t.root)) : [];
    this.tabs = tabs.length ? tabs.map((t) => ({ name: t.name, root: reId(t.root) })) : presetTabs();
    this.active = Math.min(Math.max(0, Number(saved?.active) || 0), this.tabs.length - 1);
    this.ticker = typeof saved?.ticker === "string" && TICKER_RE.test(saved.ticker) ? saved.ticker : "AAPL";
    this.focus = null;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        mkdirSync(dirname(this.layoutPath), { recursive: true });
        writeFileSync(this.layoutPath, JSON.stringify({ version: 1, active: this.active, ticker: this.ticker, tabs: this.tabs }, null, 1) + "\n");
      } catch {
        /* read-only home: the layout just isn't kept */
      }
    }, 300);
  }

  get tab() {
    return this.tabs[this.active];
  }

  uiOf(id) {
    let u = this.ui.get(id);
    if (!u) {
      u = { sel: 0, top: 0, count: 0 };
      this.ui.set(id, u);
    }
    return u;
  }

  // ---- Data ----

  async request(path, retried = false) {
    const token = await this.getToken();
    if (!token) throw Object.assign(new Error("signed out"), { status: 401 });
    const res = await fetch(`${this.api}/${path}`, { headers: { authorization: `Bearer ${token}`, "user-agent": this.ua, accept: "application/json" } });
    if (res.status === 401 && !retried && (await this.refreshToken())) return this.request(path, true);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw Object.assign(new Error(json?.error?.message ?? `HTTP ${res.status}`), { status: res.status });
    return { json, headers: res.headers };
  }

  // Cached GET: returns what is known now and refetches in the background
  // once it is older than `ttl` ms. Every render asks again, so only what is
  // on screen is ever polled.
  want(path, ttl) {
    let e = this.cache.get(path);
    const now = Date.now();
    if (!e) {
      e = { data: null, headers: null, at: 0, err: null, inflight: false };
      this.cache.set(path, e);
    }
    e.seen = now;
    if (!e.inflight && !this.fatal && now - e.at > (e.err ? Math.max(ttl, 15_000) : ttl)) {
      e.inflight = true;
      this.request(path)
        .then(({ json, headers }) => {
          e.data = json;
          e.headers = headers;
          e.err = null;
        })
        .catch((err) => {
          e.err = err;
          if (err.status === 401) this.fatal = "Your sign-in ended. Quit with q and run npx quantisnow login.";
        })
        .finally(() => {
          e.at = Date.now();
          e.inflight = false;
          this.queueRender();
        });
    }
    return e;
  }

  company(ticker) {
    if (!ticker) return null;
    const e = this.want(`tickers?q=${encodeURIComponent(ticker)}`, 3600_000);
    if (!e.data) return e.err ? { missing: true } : undefined;
    return e.data.find((h) => String(h.ticker).toUpperCase() === ticker) ?? { missing: true };
  }

  // One quotes request for every ticker on screen.
  quotes() {
    const set = new Set([...TAPE, this.ticker]);
    for (const { pane } of placePanes(this.tab.root, 0, 0, 100, 100)) {
      if (pane.kind === "watchlist") for (const t of pane.tickers ?? DEFAULT_WATCHLIST) set.add(t);
      if (pane.ticker) set.add(pane.ticker);
    }
    const key = [...set].sort().join(",");
    const e = this.want(`quotes?tickers=${encodeURIComponent(key)}`, 30_000);
    // The last answer stays on screen while a new set of tickers loads.
    if (e.data) this.lastQuotes = e.data;
    const data = e.data ?? this.lastQuotes;
    return new Map((data?.quotes ?? []).map((q) => [String(q.ticker).toUpperCase(), q]));
  }

  // ---- Lifecycle ----

  async start() {
    if (this.dump) return this.dumpFrame();
    const out = process.stdout;
    const input = process.stdin;
    this.restore = () => {
      out.write(`${ESC}[?1000l${ESC}[?1006l${ESC}[?25h${ESC}[?1049l`);
      try {
        input.setRawMode(false);
      } catch {
        /* not a tty */
      }
    };
    process.on("exit", this.restore);
    process.on("uncaughtException", (err) => {
      this.restore();
      process.stderr.write(`${err.stack ?? err}\n`);
      process.exit(1);
    });
    out.write(`${ESC}[?1049h${ESC}[?25l${ESC}[?1000h${ESC}[?1006h${ESC}[2J`);
    input.setRawMode(true);
    input.resume();
    input.on("data", (buf) => this.onInput(buf.toString("utf8")));
    out.on("resize", () => {
      this.prev = [];
      this.render();
    });
    process.on("SIGTERM", () => this.quit());
    this.loadMe();
    this.render();
    setInterval(() => {
      this.tapeShift++;
      this.render();
    }, 250);
    await new Promise(() => {});
  }

  loadMe() {
    this.request("me")
      .then(({ json }) => {
        this.me = json;
        this.queueRender();
      })
      .catch((err) => {
        if (err.status === 401) this.fatal = "Your sign-in ended. Quit with q and run npx quantisnow login.";
        else this.flash(`Couldn't reach Quantisnow: ${err.message}`);
        this.queueRender();
      });
  }

  quit() {
    this.save();
    try {
      writeFileSync(this.layoutPath, JSON.stringify({ version: 1, active: this.active, ticker: this.ticker, tabs: this.tabs }, null, 1) + "\n");
    } catch {
      /* not kept */
    }
    this.restore?.();
    process.exit(0);
  }

  // Renders one frame to stdout and exits: for a pipe, a screenshot or a
  // check that everything loads.
  async dumpFrame() {
    const [cols, rows] = this.dumpSize;
    this.size = { cols, rows };
    try {
      this.me = (await this.request("me")).json;
    } catch (err) {
      process.stderr.write(`Couldn't load the terminal: ${err.message}\n`);
      process.exit(1);
    }
    // Two passes of requests: the second follows what the first returned
    // (company ids for linked news, scores for headlines).
    for (let pass = 0; pass < 4; pass++) {
      this.frame();
      const start = Date.now();
      while ([...this.cache.values()].some((e) => e.inflight) && Date.now() - start < 15_000) await new Promise((r) => setTimeout(r, 100));
    }
    const lines = this.frame();
    const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    process.stdout.write(lines.map((l) => (this.color ? l + S.reset : strip(l).replace(/\s+$/, ""))).join("\n") + "\n");
    process.exit(0);
  }

  queueRender() {
    if (this.renderQueued || this.dump) return;
    this.renderQueued = true;
    setImmediate(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  render() {
    if (this.dump) return;
    const out = process.stdout;
    this.size = { cols: out.columns || 100, rows: out.rows || 30 };
    const lines = this.frame();
    let buf = `${ESC}[?2026h`;
    for (let i = 0; i < lines.length; i++) {
      if (this.prev[i] !== lines[i]) buf += `${ESC}[${i + 1};1H${lines[i]}${S.reset}`;
    }
    buf += `${ESC}[?2026l`;
    this.prev = lines;
    out.write(buf);
  }

  flash(text, ms = 4000) {
    this.message = { text, until: Date.now() + ms };
    this.queueRender();
  }

  // ---- Frame ----

  frame() {
    const { cols, rows } = this.size;
    const now = Date.now();
    const quotes = this.quotes();
    const lines = [this.topBar(cols, now), this.tape(cols, quotes)];
    const bodyH = Math.max(4, rows - 3);
    this.rects = placePanes(this.tab.root, 0, 2, cols, bodyH);
    if (!this.focus || !this.rects.some((r) => r.pane.id === this.focus)) this.focus = this.rects[0]?.pane.id ?? null;
    const drawn = new Map();
    for (const r of this.rects) drawn.set(r.pane.id, this.drawPane(r, quotes, now));
    for (let y = 2; y < 2 + bodyH; y++) {
      let line = "";
      for (const r of this.rects.filter((r) => y >= r.y && y < r.y + r.h).sort((a, b) => a.x - b.x)) line += drawn.get(r.pane.id)[y - r.y];
      lines.push(line);
    }
    lines.push(this.bottomBar(cols, now));
    if (this.help) this.overlayHelp(lines, cols, rows);
    return lines.slice(0, rows);
  }

  topBar(cols, now) {
    const me = this.me;
    const plan = !me
      ? ["", ""]
      : me.plus
        ? [`${me.plan[0].toUpperCase()}${me.plan.slice(1)} live`, S.green]
        : me.locked
          ? [`Free: news ${delayText(me.delaySeconds)} late, locked fields. Live: quantisnow.com/pricing`, S.amber]
          : [`Core: news ${delayText(me.delaySeconds) || "live"}${me.delaySeconds ? " late" : ""}`, S.amber];
    const tabs = [];
    this.tabs.forEach((t, i) => {
      tabs.push([` ${i + 1} ${t.name} `, i === this.active ? S.bgAmber + S.bold : S.bgBar + S.gray]);
    });
    const sess = session(now);
    const right = [
      [plan[0] ? ` ${plan[0]} ` : "", S.bgBar + plan[1]],
      [` ${sess} `, S.bgBar + (sess === "open" ? S.green : S.gray)],
      [` ${etClock(now)} ET `, S.bgBar + S.bold + S.white],
    ];
    const left = [[" QUANTISNOW ", S.bgAmber + S.bold], ...tabs, ["  ", S.bgBar], [this.ticker, S.bgBar + S.bold + S.amber], [" ", S.bgBar]];
    const rw = right.reduce((a, [t]) => a + textWidth(t), 0);
    return fit(left, Math.max(0, cols - rw), S.bgBar) + fit(right, Math.min(cols, rw), S.bgBar);
  }

  tape(cols, quotes) {
    const syms = [...new Set([...TAPE, this.ticker, ...this.watchTickers()])];
    const segs = [];
    for (const s of syms) {
      const q = quotes.get(s);
      segs.push([` ${s} `, S.bold + S.white]);
      if (q) {
        segs.push([`${price(q.price)} `, S.white]);
        segs.push([`${q.changePct > 0 ? "▲" : q.changePct < 0 ? "▼" : " "}${pct(q.changePct * 100)}`, tone(q.changePct)]);
      } else segs.push(["...", S.gray]);
      segs.push(["   ", ""]);
    }
    const total = segs.reduce((a, [t]) => a + textWidth(t), 0);
    if (total <= cols) return fit(segs, cols);
    // Scrolls when it doesn't fit.
    const shift = this.tapeShift % total;
    const doubled = [...segs, ...segs];
    let skip = shift;
    const out = [];
    for (const [t, st] of doubled) {
      const w = textWidth(t);
      if (skip >= w) {
        skip -= w;
        continue;
      }
      out.push([skip ? [...t].slice(skip).join("") : t, st]);
      skip = 0;
    }
    return fit(out, cols);
  }

  watchTickers() {
    for (const { pane } of this.rects ?? []) if (pane.kind === "watchlist") return pane.tickers ?? DEFAULT_WATCHLIST;
    return [];
  }

  bottomBar(cols, now) {
    if (this.cmd !== null) {
      const hint = this.cmdHint(this.cmd);
      return fit([[" > ", S.bgAmber + S.bold], [` ${this.cmd}`, S.bold + S.white], ["█", S.amber], [hint ? `   ${hint}` : "", S.gray]], cols);
    }
    if (this.fatal) return fit([[` ${this.fatal}`, S.bgWarn + S.white]], cols, S.bgWarn);
    if (this.message && this.message.until > now) return fit([[` ${this.message.text}`, S.amber]], cols);
    const keys = [
      ["TICKER", "load"],
      ["N Q GP W MOV", "panes"],
      ["tab ←→↑↓", "focus"],
      ["j k", "scroll"],
      ["enter", "open"],
      ["< > + -", "resize"],
      ["| _", "split"],
      ["?", "help"],
      ["q", "quit"],
    ];
    const segs = [];
    for (const [k, what] of keys) segs.push([` ${k}`, S.bold + S.white], [` ${what} `, S.gray]);
    return fit(segs, cols, S.bgBar);
  }

  cmdHint(text) {
    const c = parseCommand(text);
    if (!c) return "type a ticker, or a pane code: N CN Q GP W MOV HALT SECT CRY SIG";
    if (c.cmd === "pane") return `${PANES[c.kind].title} pane`;
    if (c.cmd === "ticker") return `load ${c.ticker}${c.kind ? ` in ${PANES[c.kind].title}` : " in every linked pane"}`;
    if (c.cmd === "tab") return this.tabs[c.tab] ? `${this.tabs[c.tab].name} tab` : "";
    return "";
  }

  overlayHelp(lines, cols, rows) {
    const text = [
      ["Command line", ""],
      ["  AAPL enter", "load a ticker into every linked pane"],
      ["  NVDA GP", "load it and jump to the chart"],
      ["  N CN Q GP W MOV HALT SECT CRY SIG", "go to that pane, or turn this pane into it"],
      ["  $W", "a ticker that looks like a pane code"],
      ["  1 2 3", "tabs (also number keys)"],
      ["  RESET", "back to the starting layout"],
      ["Keys", ""],
      ["  tab, shift-tab, arrows", "move between panes"],
      ["  j k, pgup pgdn, home end", "move in a pane (g goes to the top)"],
      ["  enter", "open a story, or load the row's ticker"],
      ["  t", "load the selected story's ticker"],
      ["  o", "open the story on quantisnow.com"],
      ["  < >  + -", "make a pane narrower, wider, shorter, taller"],
      ["  | _  ctrl-w", "split side by side, split down, close pane"],
      ["News pane", "f feed, l only this ticker, i AI impact filter"],
      ["Chart pane", "r range: 1D 1M 3M 1Y"],
      ["Watchlist", "a add the current ticker, d remove the row"],
      ["Movers", "g gainers or losers"],
      ["", "Your layout is saved when you quit. Esc or ? closes this."],
    ];
    const w = Math.min(cols - 4, 100);
    const h = Math.min(rows - 4, text.length + 2);
    const x = Math.max(0, Math.floor((cols - w) / 2));
    const y = Math.max(1, Math.floor((rows - h) / 2));
    const box = [fit([["┌" + "─".repeat(w - 2) + "┐", S.amber]], w)];
    for (const [a, b] of text.slice(0, h - 2)) {
      box.push(fit([["│ ", S.amber], [pad(a, 38), b ? S.bold + S.white : S.bold + S.amber], [pad(b, w - 42), S.gray], [" │", S.amber]], w));
    }
    box.push(fit([["└" + "─".repeat(w - 2) + "┘", S.amber]], w));
    box.forEach((row, i) => {
      if (y + i < lines.length) lines[y + i] = fit([[" ".repeat(x), ""]], x) + row + fit([], cols - x - w);
    });
  }

  // ---- Panes ----

  drawPane(r, quotes, now) {
    const { pane, w, h } = r;
    const focused = pane.id === this.focus;
    const iw = Math.max(0, w - 2);
    const ih = Math.max(0, h - 2);
    const body = this.paneBody(pane, iw, ih, quotes, now);
    const bc = focused ? S.amber + S.bold : S.gray;
    const code = PANES[pane.kind].code;
    // The title gives way to the badge, and both to the corner.
    const room = Math.max(0, w - code.length - 5);
    const badge = body.badge && textWidth(body.badge[0]) + 2 <= room - 6 ? body.badge : null;
    const titleRoom = room - (badge ? textWidth(badge[0]) + 2 : 0);
    const titleSegs = [["┌", bc], [` ${code} `, focused ? S.bgAmber + S.bold : S.bold + S.amber]];
    if (titleRoom > 2) titleSegs.push([` ${clip(body.title, titleRoom - 2)} `, focused ? S.bold + S.white : S.white]);
    if (badge) titleSegs.push([` ${badge[0]} `, badge[1]]);
    const used = titleSegs.reduce((a, [t]) => a + textWidth(t), 0);
    const out = [fit([...titleSegs, ["─".repeat(Math.max(0, w - used - 1)), bc], ["┐", bc]], w)];
    for (let i = 0; i < ih; i++) out.push(fit([["│", bc]], 1) + fit(body.lines[i] ?? [], iw, body.lines[i]?.bg ?? "") + fit([["│", bc]], 1));
    if (h >= 2) out.push(fit([["└" + "─".repeat(Math.max(0, w - 2)) + "┘", bc]], w));
    return out.slice(0, h);
  }

  // A scrolling list with fixed header and footer lines. `rows` are segment
  // lines; the selected one is highlighted when the pane has focus.
  list(pane, { title, badge, header = [], rows, footer = [], h, empty }) {
    const u = this.uiOf(pane.id);
    u.count = rows.length;
    u.sel = Math.min(Math.max(0, u.sel), Math.max(0, rows.length - 1));
    const room = Math.max(0, h - header.length - footer.length);
    if (u.sel < u.top) u.top = u.sel;
    if (u.sel >= u.top + room) u.top = u.sel - room + 1;
    u.top = Math.max(0, Math.min(u.top, Math.max(0, rows.length - room)));
    u.headerLines = header.length;
    u.room = room;
    const focused = pane.id === this.focus;
    const lines = [...header];
    if (!rows.length) lines.push([[` ${empty ?? "Loading"}`, S.gray]]);
    for (let i = u.top; i < Math.min(rows.length, u.top + room); i++) {
      const row = rows[i];
      if (i === u.sel && focused) {
        const hl = row.map(([t, st]) => [t, (st ?? "") + S.bgSel]);
        hl.bg = S.bgSel;
        lines.push(hl);
      } else lines.push(row);
    }
    while (lines.length < h - footer.length) lines.push([]);
    lines.push(...footer);
    return { title, badge, lines, selFill: focused };
  }

  paneBody(pane, w, h, quotes, now) {
    switch (pane.kind) {
      case "news":
        return this.newsPane(pane, w, h, now);
      case "story":
        return this.storyPane(pane, w, h);
      case "quote":
        return this.quotePane(pane, w, h, quotes);
      case "chart":
        return this.chartPane(pane, w, h);
      case "watchlist":
        return this.watchPane(pane, w, h, quotes);
      case "movers":
        return this.moversPane(pane, w, h);
      case "halts":
        return this.haltsPane(pane, w, h);
      case "sectors":
        return this.sectorsPane(pane, w, h);
      case "crypto":
        return this.cryptoPane(pane, w, h);
      case "signals":
        return this.signalsPane(pane, w, h);
      default:
        return { title: pane.kind, lines: [] };
    }
  }

  tickerOf(pane) {
    return pane.ticker ?? this.ticker;
  }

  newsPath(pane) {
    const feed = NEWS_FEEDS.some(([s]) => s === pane.feed) ? pane.feed : "all-insights";
    const q = new URLSearchParams({ limit: "50" });
    if (pane.linked) {
      const c = this.company(this.tickerOf(pane));
      if (c === undefined) return { wait: true, feed };
      if (c.missing) return { missing: true, feed };
      q.set("companyIds", String(c.id));
    }
    if (pane.impact && this.me?.plus) q.set("metrics", JSON.stringify({ impactMin: pane.impact }));
    return { path: `feed/${feed}?${q}`, feed };
  }

  newsPane(pane, w, h, now) {
    const np = this.newsPath(pane);
    const label = NEWS_FEEDS.find(([s]) => s === np.feed)?.[1] ?? "News";
    const title = `${label}${pane.linked ? ` · ${this.tickerOf(pane)}` : ""}${pane.impact ? ` · impact ${pane.impact}+` : ""}`;
    if (np.wait) return this.list(pane, { title, rows: [], h });
    if (np.missing) return this.list(pane, { title, rows: [], h, empty: `No company found for ${this.tickerOf(pane)}. l shows every ticker.` });
    const e = this.want(np.path, 10_000);
    const items = Array.isArray(e.data) ? e.data : [];
    pane._items = items;
    const header = [];
    const paused = Number(e.headers?.get("x-feed-paused"));
    const delay = Number(e.headers?.get("x-feed-delay"));
    if (paused > 0) {
      const left = paused - (now - e.at) / 1000;
      const line =
        left <= 0
          ? " Free feed resuming"
          : w >= 80
            ? ` Free feed paused. New stories in ${countdown(left)}. Live without pauses: quantisnow.com/pricing`
            : ` Paused, new stories in ${countdown(left)}. Plans: quantisnow.com/pricing`;
      const banner = [[line, S.bgWarn + S.white]];
      banner.bg = S.bgWarn;
      header.push(banner);
    }
    // Scores are public, one-line summaries are Plus.
    const ids = items.slice(0, 50).map((i) => i.id).sort((a, b) => a - b).join(",");
    const sc = ids ? this.want(`scores?ids=${ids}`, 30_000).data : null;
    const tw = 6;
    const rows = items.map((it) => {
      const [src, srcStyle] = source(it.parser, it.category);
      const tks = it.companies.filter((c) => c.ticker).slice(0, 2).map((c) => c.ticker);
      const s = sc?.scores?.[it.id];
      const segs = [[pad(stamp(it.publishedAt ?? it.discoveredAt, now), tw), S.gray], [" "], [pad(src, 7), srcStyle + S.bold], [" "]];
      if (w >= 60) segs.push([pad(tks.join(" "), 11), S.amber + S.bold], [" "]);
      else segs.push([pad(tks[0] ?? "", 6), S.amber + S.bold], [" "]);
      // AI impact 1-5, colored by sentiment (1-5, 3 neutral) from impact 4 up.
      segs.push([s ? String(s.impact).padStart(2) : "  ", s && s.impact >= 4 ? sentTone(s.sentiment) + S.bold : S.gray], [" "]);
      segs.push([it.title, it.id === this.story?.id ? S.bold + S.cyan : s?.impact >= 4 ? S.bold + S.white : S.white]);
      return segs;
    });
    const footer = [];
    if (h >= 8 && items.length) {
      const sel = items[this.uiOf(pane.id).sel];
      if (sel) {
        const summary = sc?.summaries?.[sel.id];
        if (summary) footer.push([[" AI ", S.bgSel + S.bold], [` ${summary}`, S.white]]);
        else if (this.me && !this.me.plus) footer.push([[" AI ", S.bgBar + S.gray], [" One-line AI summary on Plus ", S.dim + S.gray], ["░".repeat(Math.max(0, w - 34)), S.gray]]);
      }
    }
    const badge = delay > 0 ? [`${delayText(delay)} late`, S.amber] : null;
    return this.list(pane, { title, badge, header, rows, footer, h, empty: e.err ? `Couldn't load: ${e.err.message}. Retrying.` : e.data ? "No stories yet." : "Loading" });
  }

  storyPane(pane, w, h) {
    const st = this.story;
    const u = this.uiOf(pane.id);
    if (!st) return { title: "Story", lines: [[[" Pick a headline in a News pane and press enter.", S.gray]]] };
    const body = this.want(`story/${st.id}`, 3600_000).data;
    const ai = this.want(`story/${st.id}/ai`, 300_000).data;
    const L = [];
    const [src, srcStyle] = source(st.parser, st.category);
    L.push([[` ${stamp(st.at)} `, S.gray], [src, srcStyle + S.bold], ["  "], [st.tickers.slice(0, 6).join(" "), S.amber + S.bold]]);
    const headline = ai?.insight?.headline || st.title;
    for (const line of wrap(headline, w - 2)) L.push([[` ${line}`, S.bold + S.white]]);
    if (ai?.insight?.headline && ai.insight.headline !== st.title) for (const line of wrap(st.title, w - 2)) L.push([[` ${line}`, S.gray]]);
    L.push([]);
    if (ai?.score) {
      const sent = ai.score.sentiment;
      L.push([[" Impact ", S.gray], [`${ai.score.impact}/5`, S.bold + S.white], ["   Sentiment ", S.gray], [sentWord(sent), sentTone(sent) + S.bold]]);
    }
    const lk = ai?.insight?.locked;
    if (ai?.insight) {
      for (const line of wrap(ai.insight.explanation, w - 2)) L.push([[` ${line}`, S.white]]);
      if (lk) {
        // Free: the rest of the write-up shows as blurred lines.
        if (lk.explanation) for (let i = 0; i < 2; i++) L.push([[` ${blur(w - 2 - i * 9)}`, BLUR]]);
        for (let i = 0; i < lk.keyFigures; i++) L.push([[` ${blur(Math.min(26, Math.floor(w / 2)) - 1)} `, BLUR], [blur(8), BLUR]]);
        for (let i = 0; i < lk.positives; i++) L.push([[" + ", S.green + S.bold], [blur(Math.max(4, w - 12 - (i % 3) * 5)), BLUR]]);
        for (let i = 0; i < lk.negatives; i++) L.push([[" - ", S.red + S.bold], [blur(Math.max(4, w - 14 - (i % 3) * 5)), BLUR]]);
        if (lk.explanation || lk.keyFigures || lk.positives || lk.negatives) L.push([[" The full AI write-up is on Plus: quantisnow.com/pricing", S.amber]]);
      }
      for (const k of ai.insight.keyFigures ?? []) L.push([[` ${pad(k.label, Math.min(28, Math.floor(w / 2)) - 1)} `, S.gray], [k.value, S.bold + S.white]]);
      for (const p of ai.insight.positives ?? []) wrap(p, w - 4).forEach((line, i) => L.push([[i ? "   " : " + ", S.green + S.bold], [line, S.white]]));
      for (const p of ai.insight.negatives ?? []) wrap(p, w - 4).forEach((line, i) => L.push([[i ? "   " : " - ", S.red + S.bold], [line, S.white]]));
      L.push([]);
    }
    if (!body) L.push([[" Loading the text", S.gray]]);
    else {
      for (const b of body.blocks.slice(0, 300)) {
        if (b.type === "h") {
          L.push([]);
          for (const line of wrap(b.text, w - 2)) L.push([[` ${line}`, S.bold + S.white]]);
        } else if (b.type === "p") {
          for (const line of wrap(b.text, w - 2)) L.push([[` ${line}`, ""]]);
          L.push([]);
        } else if (b.type === "table") {
          for (const row of b.rows.slice(0, 40)) L.push([[` ${row.filter(Boolean).join("  |  ")}`, S.gray]]);
          L.push([]);
        }
      }
      if (body.truncated) L.push([[" The rest is on the full page (o).", S.gray]]);
    }
    u.count = L.length;
    u.room = h;
    u.top = Math.max(0, Math.min(u.sel, Math.max(0, L.length - h)));
    u.sel = u.top;
    return { title: clip(st.title, Math.max(10, w - 14)), lines: L.slice(u.top, u.top + h), badge: L.length > h ? [`${Math.round(((u.top + h) / L.length) * 100)}%`, S.gray] : null };
  }

  quotePane(pane, w, h, quotes) {
    const t = this.tickerOf(pane);
    const q = quotes.get(t);
    const c = this.company(t);
    const stats = c?.id ? this.want(`stats/${c.id}`, 1800_000).data : null;
    const L = [];
    L.push([[` ${t}`, S.bold + S.amber], ["  "], [c?.name ?? "", S.white]]);
    if (c?.sector) L.push([[` ${c.sector}`, S.gray]]);
    L.push([]);
    if (!q) L.push([[" Waiting for a price", S.gray]]);
    else {
      L.push([[` ${price(q.price)}`, S.bold + S.white], ["  "], [`${q.change > 0 ? "+" : ""}${Number.isFinite(q.change) ? q.change.toFixed(2) : "-"}  ${pct(q.changePct * 100)}`, tone(q.changePct) + S.bold]]);
      L.push([[` as of ${stamp(q.asOf)}`, S.gray]]);
      L.push([]);
      const kv = (k, v) => [[` ${pad(k, 11)}`, S.gray], v === LOCKED ? [blur(8) + "   ", BLUR] : [pad(v, 11), S.white]];
      const ql = new Set([...(q.locked ?? []), ...(stats?.locked ?? [])]);
      const L_ = (key, v) => (ql.has(key) ? LOCKED : v);
      const pairs = [
        ["Open", price(q.open)],
        ["High", price(q.dayHigh)],
        ["Low", price(q.dayLow)],
        ["Prev close", price(q.prevClose)],
        ["VWAP", L_("vwap", price(q.vwap))],
        ["Volume", L_("volume", big(q.volume))],
        ["Mkt cap", big(stats?.marketCap)],
        ["Shares", L_("sharesOutstanding", big(stats?.sharesOutstanding))],
        ["EPS", L_("eps", stats?.eps ? `${stats.eps.value.toFixed(2)} ${stats.eps.basis}` : "-")],
        ["P/E", L_("eps", stats?.eps?.value > 0 ? (q.price / stats.eps.value).toFixed(1) : "-")],
      ];
      const twoCols = w >= 48;
      for (let i = 0; i < pairs.length; i += twoCols ? 2 : 1) {
        const a = kv(...pairs[i]);
        L.push(twoCols && pairs[i + 1] ? [...a, ...kv(...pairs[i + 1])] : a);
      }
    }
    if (q && (q.locked?.length || stats?.locked?.length) && L.length < h - 1) L.push([], [[" Volume, VWAP, shares and EPS: Plus", S.amber]]);
    return { title: t, badge: pane.ticker ? ["pinned", S.gray] : null, lines: L.slice(0, h) };
  }

  chartPane(pane, w, h) {
    const t = this.tickerOf(pane);
    const range = pane.range ?? "1M";
    const e = this.want(`bars/${encodeURIComponent(t)}`, 120_000);
    const title = `${t}  ${["1D", "1M", "3M", "1Y"].map((r) => (r === range ? `[${r}]` : r)).join(" ")}`;
    const daily = e.data?.bars ?? [];
    const take = { "1M": 22, "3M": 63, "1Y": 252 }[range];
    if (range === "1D" && e.data?.intradayLocked) {
      // Free: a blurred chart where the intraday line would be.
      const L = [[[" The live 1D chart is on Plus. r switches range.", S.amber]]];
      for (let i = 0; i < Math.max(1, h - 2); i++) L.push([[` ${blur(Math.max(4, w - 12 - Math.round(Math.sin(i) * 6)))}`, BLUR]]);
      return { title, lines: L.slice(0, h) };
    }
    const bars = range === "1D" ? e.data?.intradayBars ?? [] : daily.slice(-take);
    if (bars.length < 2) {
      const why = e.err ? ` No chart for ${t}.` : !e.data ? " Loading" : range === "1D" ? " No trades yet today. r switches to 1M." : " Not enough prices yet.";
      return { title, lines: [[[why, S.gray]]] };
    }
    const closes = bars.map((b) => b.c);
    const lo = Math.min(...bars.map((b) => b.l ?? b.c));
    const hi = Math.max(...bars.map((b) => b.h ?? b.c));
    const first = closes[0];
    const last = closes[closes.length - 1];
    const chg = ((last - first) / first) * 100;
    const axis = 9;
    const ch = Math.max(1, h - 2);
    const art = brailleChart(closes, Math.max(4, w - axis - 1), ch, lo, hi);
    const L = [[[` ${price(last)} `, S.bold + S.white], [`${pct(chg)} over ${range}`, tone(chg)], [`   L ${price(lo)}  H ${price(hi)}`, S.gray]]];
    art.forEach((row, i) => {
      const label = i === 0 ? price(hi) : i === ch - 1 ? price(lo) : i === Math.floor(ch / 2) ? price((hi + lo) / 2) : "";
      L.push([[` ${row}`, tone(chg)], [pad(label, axis, "right"), S.gray]]);
    });
    const fmt = (iso) => (range === "1D" ? etClock(Date.parse(iso)).slice(0, 5) : String(iso).slice(0, 10));
    const a = fmt(bars[0].t);
    const b = fmt(bars[bars.length - 1].t);
    L.push([[` ${a}${" ".repeat(Math.max(1, w - axis - a.length - b.length - 1))}${b}`, S.gray]]);
    return { title, lines: L.slice(0, h) };
  }

  watchPane(pane, w, h, quotes) {
    const list = pane.tickers ?? [...DEFAULT_WATCHLIST];
    pane._rowsTickers = list;
    const rows = list.map((t) => {
      const q = quotes.get(t);
      return [
        [` ${pad(t, 7)}`, (t === this.ticker ? S.amber : S.white) + S.bold],
        [pad(q ? price(q.price) : "...", Math.max(8, w - 18), "right"), S.white],
        [pad(q ? pct(q.changePct * 100) : "", 9, "right"), q ? tone(q.changePct) : S.gray],
      ];
    });
    return this.list(pane, { title: `${list.length} tickers`, rows, h, empty: "Empty. Press a to add the current ticker." });
  }

  moversPane(pane, w, h) {
    const e = this.want("movers", 30_000);
    const side = pane.side === "losers" ? "losers" : "gainers";
    const data = e.data?.[side] ?? [];
    pane._rowsTickers = data.map((m) => m.ticker);
    const rows = data.map((m) => [
      [` ${pad(m.ticker, 6)}`, S.bold + S.amber],
      [pad(price(m.price), 9, "right"), S.white],
      [pad(pct(m.percentChange, 1), 9, "right"), tone(m.percentChange) + S.bold],
      [w > 40 ? `  ${m.news?.[0]?.title ?? m.name ?? ""}` : "", S.gray],
    ]);
    // Free: the rest of the list as blurred rows.
    const hidden = e.data?.lockedRows?.[side] ?? 0;
    for (let i = 0; i < hidden; i++) rows.push([[` ${blur(5)} `, BLUR], [pad(blur(6), 9, "right"), BLUR], [pad(blur(5), 9, "right"), BLUR], [w > 40 ? `  ${blur(Math.max(4, w - 34 - (i % 4) * 4))}` : "", BLUR]]);
    const footer = hidden && h >= 6 ? [[[` ${hidden} more ${side} on Plus: quantisnow.com/pricing`, S.amber]]] : [];
    const delay = e.data?.delaySeconds;
    return this.list(pane, {
      title: side === "gainers" ? "Gainers (g: losers)" : "Losers (g: gainers)",
      badge: delay ? [`${delayText(delay)} late`, S.amber] : e.data?.session?.live === false ? ["last session", S.gray] : null,
      rows,
      footer,
      h,
      empty: e.err ? `Couldn't load: ${e.err.message}` : e.data ? "No movers right now." : "Loading",
    });
  }

  haltsPane(pane, w, h) {
    const e = this.want("halts", 30_000);
    const all = [...(e.data?.active ?? []).map((x) => ({ ...x, live: true })), ...(e.data?.recent ?? [])];
    pane._rowsTickers = all.map((x) => x.symbol);
    const t = (ms) => (ms ? etClock(ms).slice(0, 5) : "");
    const rows = all.map((x) => [
      [` ${pad(x.symbol, 6)}`, S.bold + (x.live ? S.red : S.amber)],
      [pad(t(x.haltAt), 6), S.gray],
      [x.live ? pad("HALTED", 8) : pad(x.resumedAt ? `> ${t(x.resumedAt)}` : "", 8), x.live ? S.red + S.bold : S.green],
      [x.reason ?? "", S.white],
    ]);
    return this.list(pane, {
      title: "Trading halts",
      badge: e.data?.active?.length ? [`${e.data.active.length} active`, S.red] : null,
      rows,
      h,
      empty: e.err ? `Couldn't load: ${e.err.message}` : e.data ? "No halts today." : "Loading",
    });
  }

  sectorsPane(pane, w, h) {
    const e = this.want("sectors", 120_000);
    const sectors = [...(e.data?.sectors ?? [])].sort((a, b) => (b.day ?? -99) - (a.day ?? -99));
    const nameW = Math.max(10, Math.min(24, w - 22));
    const maxAbs = Math.max(0.0001, ...sectors.map((s) => Math.abs(s.day ?? 0)));
    const barW = Math.max(0, w - nameW - 18);
    const rows = sectors.map((s) => {
      const n = Math.round((Math.abs(s.day ?? 0) / maxAbs) * barW);
      const name = s.slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
      return [
        [` ${pad(name, nameW)}`, S.white],
        [pad(pct(s.day == null ? NaN : s.day * 100, 2), 8, "right"), tone(s.day) + S.bold],
        [pad(pct(s.month == null ? NaN : s.month * 100, 1), 8, "right"), tone(s.month)],
        [" " + "█".repeat(n), tone(s.day)],
      ];
    });
    return this.list(pane, { title: "Sectors  day  month", rows, h, empty: e.err ? `Couldn't load: ${e.err.message}` : "Loading" });
  }

  cryptoPane(pane, w, h) {
    const e = this.want("crypto", 60_000);
    const coins = e.data?.coins ?? [];
    const sw = Math.max(0, w - 28);
    const rows = coins.map((c) => [
      [` ${pad(c.symbol, 6)}`, S.bold + S.amber],
      [pad(price(c.price), 11, "right"), S.white],
      [pad(pct(c.changePct24h, 1), 8, "right"), tone(c.changePct24h)],
      [sw > 3 ? ` ${spark(c.spark ?? [], sw - 1)}` : "", tone(c.changePct24h)],
    ]);
    return this.list(pane, { title: "Crypto  24h", rows, h, empty: e.err ? `Couldn't load: ${e.err.message}` : "Loading" });
  }

  signalsPane(pane, w, h) {
    const t = this.tickerOf(pane);
    const e = this.want(`signals/${encodeURIComponent(t)}`, 300_000);
    const sigs = e.data?.signals ?? [];
    const rows = sigs.map((s) => [
      [` ${s.direction > 0 ? "▲" : s.direction < 0 ? "▼" : "•"} `, s.direction > 0 ? S.green : s.direction < 0 ? S.red : S.gray],
      s.locked ? [pad(blur(2), 4, "right"), BLUR] : [pad(String(s.strength), 4, "right"), S.bold + S.white],
      ["  "],
      s.locked ? [`${blur(Math.max(4, Math.min(40, w - 30)))}  ${s.feedName}`, BLUR] : [s.headline, S.white],
    ]);
    const lockedCount = sigs.filter((s) => s.locked).length;
    const footer = [];
    const sel = sigs[this.uiOf(pane.id).sel];
    if (sel && h >= 7) {
      footer.push([[` ${sel.label} · ${sel.feedName} · ${stamp(sel.observedAt)}`, S.gray]]);
      if (e.data?.detail && sel.detail) {
        const kv = Object.entries(sel.detail).filter(([, v]) => v !== null && typeof v !== "object").slice(0, 3);
        footer.push([[` ${kv.map(([k, v]) => `${k} ${v}`).join("  ")}`, S.white]]);
      } else if (this.me && !this.me.premium) footer.push([[" Evidence ", S.bgBar + S.gray], [" behind each signal is on Premium ", S.dim + S.gray], ["░".repeat(Math.max(0, w - 46)), S.gray]]);
    }
    if (lockedCount && h >= 9) footer.push([[` ${lockedCount} more signal${lockedCount === 1 ? "" : "s"} on Plus: quantisnow.com/pricing`, S.amber]]);
    return this.list(pane, { title: `${t} signals`, rows, footer, h, empty: e.err ? `Couldn't load: ${e.err.message}` : e.data ? `No data signals for ${t} in the last 30 days.` : "Loading" });
  }

  // ---- Actions ----

  focusedRect() {
    return this.rects?.find((r) => r.pane.id === this.focus) ?? null;
  }

  setTicker(t, kind = null) {
    this.ticker = t;
    // A ticker typed with a pane code goes to that pane even if pinned.
    this.save();
    if (kind) this.goToPane(kind);
    const c = this.company(t);
    if (c?.missing) this.flash(`${t}: no company page for it, so linked news is empty. Quotes and charts still load.`);
    this.queueRender();
  }

  goToPane(kind) {
    const hit = this.rects.find((r) => r.pane.kind === kind);
    if (hit) {
      this.focus = hit.pane.id;
      return;
    }
    // Not on this tab: the focused pane turns into it.
    const r = this.focusedRect();
    if (!r) return;
    const keep = { id: r.pane.id };
    for (const k of Object.keys(r.pane)) delete r.pane[k];
    Object.assign(r.pane, keep, { kind }, kind === "news" ? { feed: "all-insights" } : kind === "watchlist" ? { tickers: [...DEFAULT_WATCHLIST] } : {});
    this.ui.delete(r.pane.id);
    this.save();
  }

  openStory(it) {
    this.story = {
      id: it.id,
      title: it.title,
      at: it.publishedAt ?? it.discoveredAt,
      parser: it.parser,
      category: it.category,
      tickers: it.companies.filter((c) => c.ticker).map((c) => c.ticker),
    };
    const reader = this.rects.find((r) => r.pane.kind === "story");
    if (reader) this.uiOf(reader.pane.id).sel = 0;
    else this.flash("Story opened. Add a reader with CN, or press o for the full page.");
  }

  storyUrl() {
    if (!this.story) return null;
    const slug =
      this.story.title
        .replace(/[^\w\s-]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .split(" ")
        .slice(0, 10)
        .join("-")
        .toLowerCase() || "news";
    return `${this.site}/insight/${slug}-${this.story.id}`;
  }

  enter(r) {
    const p = r.pane;
    const u = this.uiOf(p.id);
    if (p.kind === "news") {
      const it = p._items?.[u.sel];
      if (it) this.openStory(it);
    } else if (p._rowsTickers?.[u.sel]) this.setTicker(p._rowsTickers[u.sel]);
  }

  move(id, delta) {
    const u = this.uiOf(id);
    const max = Math.max(0, (u.count ?? 0) - 1);
    u.sel = Math.max(0, Math.min(max, u.sel + delta));
  }

  runCommand(text) {
    let c = parseCommand(text.replace(/^\$/, ""));
    if (text.trim().startsWith("$") && c && c.cmd !== "ticker") {
      const t = text.trim().slice(1).toUpperCase();
      c = TICKER_RE.test(t) ? { cmd: "ticker", ticker: t, kind: null } : c;
    }
    if (!c) return;
    if (c.cmd === "help") this.help = true;
    else if (c.cmd === "quit") this.quit();
    else if (c.cmd === "reset") {
      this.tabs = presetTabs();
      this.active = 0;
      this.ui.clear();
      this.save();
      this.flash("Back to the starting layout.");
    } else if (c.cmd === "tab") {
      if (this.tabs[c.tab]) this.active = c.tab;
      this.save();
    } else if (c.cmd === "pane") this.goToPane(c.kind);
    else if (c.cmd === "ticker") this.setTicker(c.ticker, c.kind);
    else this.flash(`Not a ticker or pane code: ${c.text}. ? for help.`);
  }

  paneKey(r, k) {
    const p = r.pane;
    const u = this.uiOf(p.id);
    if (p.kind === "news") {
      if (k === "f") {
        const i = NEWS_FEEDS.findIndex(([s]) => s === p.feed);
        p.feed = NEWS_FEEDS[(i + 1) % NEWS_FEEDS.length][0];
        u.sel = 0;
      } else if (k === "l") {
        p.linked = !p.linked;
        u.sel = 0;
      } else if (k === "i") {
        if (!this.me?.plus) return this.flash("The AI impact filter is on Plus. quantisnow.com/pricing");
        p.impact = IMPACT_STEPS[(IMPACT_STEPS.indexOf(p.impact ?? null) + 1) % IMPACT_STEPS.length];
        u.sel = 0;
      } else if (k === "t") {
        const tk = p._items?.[u.sel]?.companies.find((c) => c.ticker)?.ticker;
        if (tk) this.setTicker(tk);
      } else return false;
    } else if (p.kind === "chart" && k === "r") {
      const order = ["1D", "1M", "3M", "1Y"];
      p.range = order[(order.indexOf(p.range ?? "1M") + 1) % order.length];
    } else if (p.kind === "movers" && k === "g") {
      p.side = p.side === "losers" ? "gainers" : "losers";
      u.sel = 0;
    } else if (p.kind === "watchlist" && k === "a") {
      p.tickers = p.tickers ?? [...DEFAULT_WATCHLIST];
      if (!p.tickers.includes(this.ticker)) p.tickers.push(this.ticker);
      u.sel = p.tickers.indexOf(this.ticker);
    } else if (p.kind === "watchlist" && (k === "d" || k === "x")) {
      p.tickers = (p.tickers ?? [...DEFAULT_WATCHLIST]).filter((_, i) => i !== u.sel);
    } else return false;
    this.save();
    return true;
  }

  onInput(s) {
    // Mouse (SGR): \x1b[<b;x;yM or m
    const mouse = [...s.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)];
    if (mouse.length) {
      for (const m of mouse) this.onMouse(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - 1, m[4] === "M");
      return this.render();
    }
    if (this.cmd !== null) return this.onCmdInput(s);
    if (this.help) {
      if (s === ESC || s === "?" || s === "q" || s === "\r") this.help = false;
      return this.render();
    }
    const r = this.focusedRect();
    const keys = {
      "\x1b[A": "up",
      "\x1b[B": "down",
      "\x1b[C": "right",
      "\x1b[D": "left",
      "\x1b[5~": "pgup",
      "\x1b[6~": "pgdn",
      "\x1b[H": "home",
      "\x1b[F": "end",
      "\x1b[1~": "home",
      "\x1b[4~": "end",
      "\x1b[Z": "backtab",
      "\t": "tab",
      "\r": "enter",
      "\x03": "ctrl-c",
      "\x17": "ctrl-w",
      [ESC]: "esc",
    };
    const k = keys[s] ?? s;
    if (k === "ctrl-c" || k === "q") return this.quit();
    if (k === "?") this.help = true;
    else if (k === "/" || k === ":") this.cmd = "";
    else if (/^[A-Z$]$/.test(k)) this.cmd = k;
    else if (/^[1-9]$/.test(k)) {
      if (this.tabs[Number(k) - 1]) this.active = Number(k) - 1;
      this.save();
    } else if (k === "tab" || k === "backtab") {
      const i = this.rects.findIndex((x) => x.pane.id === this.focus);
      this.focus = this.rects[(i + (k === "tab" ? 1 : this.rects.length - 1)) % this.rects.length].pane.id;
    } else if (["up", "down", "left", "right"].includes(k) && r) {
      const n = neighbour(this.rects, r, k);
      if (n) this.focus = n.pane.id;
    } else if (r && (k === "j" || k === "k")) {
      this.move(r.pane.id, k === "j" ? 1 : -1);
    } else if (r && (k === "pgdn" || k === "pgup" || k === " ")) {
      const u = this.uiOf(r.pane.id);
      this.move(r.pane.id, (k === "pgup" ? -1 : 1) * Math.max(1, (u.room ?? 10) - 1));
    } else if (r && (k === "home" || (k === "g" && r.pane.kind !== "movers"))) this.uiOf(r.pane.id).sel = 0;
    else if (r && k === "end") this.uiOf(r.pane.id).sel = Math.max(0, (this.uiOf(r.pane.id).count ?? 1) - 1);
    else if (r && k === "enter") this.enter(r);
    else if (k === "o") {
      const url = this.storyUrl();
      if (url) this.open(url);
      else this.flash("Open a story first.");
    } else if (r && (k === ">" || k === "<" || k === "+" || k === "=" || k === "-")) {
      const dir = k === ">" || k === "<" ? "h" : "v";
      const step = k === ">" || k === "+" || k === "=" ? 5 : -5;
      if (resizePane(this.tab.root, r.path, dir, step)) this.save();
    } else if (r && (k === "|" || k === "_")) {
      const np = { id: paneId(), kind: "news", feed: "all-insights" };
      this.tab.root = splitPane(this.tab.root, r.path, k === "|" ? "h" : "v", np);
      this.focus = np.id;
      this.flash("New News pane. Type a pane code (Q, GP, W...) to change it.");
      this.save();
    } else if (r && k === "ctrl-w") {
      if (this.rects.length <= 1) this.flash("That's the last pane.");
      else {
        this.tab.root = closePane(this.tab.root, r.path);
        this.focus = null;
        this.save();
      }
    } else if (r) this.paneKey(r, k);
    this.render();
  }

  onCmdInput(s) {
    if (s === ESC || s === "\x03") this.cmd = null;
    else if (s === "\r") {
      const text = this.cmd;
      this.cmd = null;
      this.runCommand(text);
    } else if (s === "\x7f" || s === "\b") this.cmd = this.cmd.slice(0, -1);
    else if (s === "\x15") this.cmd = "";
    else if (/^[\x20-\x7e]+$/.test(s)) this.cmd = (this.cmd + s.toUpperCase()).slice(0, 40);
    this.render();
  }

  onMouse(b, x, y, down) {
    if (!down) return;
    if (b === 64 || b === 65) {
      const r = this.rects.find((q) => x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h);
      if (r) this.move(r.pane.id, b === 64 ? -3 : 3);
      return;
    }
    if (b !== 0) return;
    if (y === 0) {
      // Tabs in the top bar.
      let at = 12;
      this.tabs.forEach((t, i) => {
        const w = t.name.length + 4;
        if (x >= at && x < at + w) this.active = i;
        at += w;
      });
      return;
    }
    const r = this.rects.find((q) => x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h);
    if (!r) return;
    this.focus = r.pane.id;
    const u = this.uiOf(r.pane.id);
    if (r.pane.kind === "story" || u.headerLines === undefined) return;
    const row = u.top + (y - r.y - 1 - u.headerLines);
    if (row >= 0 && row < u.count && y - r.y - 1 - u.headerLines < u.room) {
      const again = this.lastClick && this.lastClick.id === r.pane.id && this.lastClick.row === row && Date.now() - this.lastClick.at < 600;
      u.sel = row;
      if (again || r.pane.kind === "news") this.enter(r);
      this.lastClick = { id: r.pane.id, row, at: Date.now() };
    }
  }

  open(url) {
    import("node:child_process").then(({ spawn }) => {
      const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
      try {
        spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
        this.flash(`Opened ${url}`);
      } catch {
        this.flash(url, 10_000);
      }
    });
  }
}

export { CODES };
