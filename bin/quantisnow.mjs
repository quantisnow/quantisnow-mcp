#!/usr/bin/env node
// quantisnow: the Quantisnow SEC API from a terminal, and an MCP bridge for
// AI clients. Docs: https://www.quantisnow.com/sec-api/cli

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  API,
  DATASETS,
  EIGHT_K_ITEMS,
  KEYS_URL,
  SITE,
  KEY_RE,
  MCP_CLIENTS,
  MCP_URL,
  SCREENER_SERVER,
  SEC_SERVER,
  bold,
  configPath,
  congressQuery,
  cyan,
  dim,
  eventsQuery,
  filingsQuery,
  financialsQuery,
  formatFilters,
  formatResults,
  formatScreen,
  formatStocks,
  holdersQuery,
  httpEntry,
  insidersQuery,
  intFlag,
  maskKey,
  measureNames,
  mergeConfig,
  parseArgs,
  parseMcpBody,
  red,
  screenArgs,
  stdioEntry,
} from "../src/lib.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const UA = `quantisnow-cli/${VERSION} node/${process.versions.node}`;
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const CONFIG = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "quantisnow", "config.json");

// ---- Key ----

function readConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG, "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(next) {
  mkdirSync(dirname(CONFIG), { recursive: true });
  writeFileSync(CONFIG, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(CONFIG, 0o600);
  } catch {
    /* Windows */
  }
}

// Refreshes a browser sign-in that is about to expire. Returns the access token.
async function oauthToken(force = false) {
  const cfg = readConfig();
  const o = cfg.oauth;
  if (!o?.accessToken) return null;
  if (!force && o.expiresAt > Date.now() + 60_000) return o.accessToken;
  const res = await fetch(`${SITE}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: o.refreshToken, client_id: o.clientId }),
  });
  if (!res.ok) return null;
  const t = await res.json();
  saveConfig({ ...cfg, oauth: { ...o, accessToken: t.access_token, refreshToken: t.refresh_token ?? o.refreshToken, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000 } });
  return t.access_token;
}

// The credential for this run: --key, QUANTISNOW_API_KEY, a saved key, or a
// saved browser sign-in.
async function credential(flags) {
  if (typeof flags.key === "string" && flags.key) return flags.key;
  if (process.env.QUANTISNOW_API_KEY) return process.env.QUANTISNOW_API_KEY;
  const cfg = readConfig();
  if (cfg.apiKey) return cfg.apiKey;
  return oauthToken();
}

function usingOAuth(flags) {
  return !(typeof flags.key === "string" && flags.key) && !process.env.QUANTISNOW_API_KEY && !readConfig().apiKey && Boolean(readConfig().oauth);
}

async function needKey(flags) {
  const key = await credential(flags);
  if (key) return key;
  fail(`Not signed in. Run ${bold("npx quantisnow login", tty)} (free, no card).`);
}

// ---- HTTP ----

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call(key, path, body, method = "POST", retried = false) {
  const res = await fetch(`${API}/${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": UA },
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  if (res.status === 401 && !retried && !KEY_RE.test(key)) {
    const fresh = await oauthToken(true);
    if (fresh) return call(fresh, path, body, method, true);
  }
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? "http_error", json?.error?.message ?? `HTTP ${res.status}`);
  const credits = res.headers.get("x-credits-remaining");
  const left = res.headers.get("x-ratelimit-remaining");
  return { json, left: left === null ? null : Number(left), credits: credits === null ? null : Number(credits) };
}

function fail(msg, code = 1) {
  process.stderr.write(`${red("Error:", process.stderr.isTTY)} ${msg}\n`);
  process.exit(code);
}

function print(out, flags) {
  if (flags.json) {
    process.stdout.write(JSON.stringify(out.json, null, 2) + "\n");
    return;
  }
  process.stdout.write(formatResults(out.json, { color: tty, links: !flags.noLinks }) + "\n");
  // Quiet unless the account is about to run out. A call paid from credits
  // carries x-credits-remaining; the plan's monthly count only matters without it.
  if (out.credits !== null) {
    if (out.credits <= 3) process.stderr.write(dim(`${out.credits} call${out.credits === 1 ? "" : "s"} left. More: ${KEYS_URL}\n`, process.stderr.isTTY));
  } else if (out.left !== null && out.left > 0 && out.left < 100) process.stderr.write(dim(`${out.left} calls left this month.\n`, process.stderr.isTTY));
}

async function run(flags, path, body) {
  const key = await needKey(flags);
  try {
    print(await call(key, path, body), flags);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 401) fail(`${err.message}\nRun npx quantisnow login to sign in again.`);
      fail(err.message);
    }
    fail(`Couldn't reach ${API}: ${err.message}`);
  }
}

// ---- Commands ----

const HELP = `
${bold("quantisnow", tty)} ${dim(`v${VERSION}`, tty)}  SEC EDGAR data from your terminal and your AI tools

${bold("Start", tty)}
  npx quantisnow login                     Sign in in your browser (free, no card)
  npx quantisnow mcp install claude-code   Plug the SEC API into Claude Code (or cursor, claude-desktop, vscode, windsurf, codex, gemini)

${bold("Search", tty)}
  search "going concern" --forms 10-K       Words and phrases inside every SEC filing, exhibits included
  ask "insider buys over $1M this week"     Plain English, we write the query
  insiders NVDA                             Recent insider buys (--sells, --all, --min 1m, --days 90)
  filings TSLA --form 8-K                   A company's filings (--days 365)
  events officers                           8-K items: ${Object.keys(EIGHT_K_ITEMS).slice(0, 6).join(", ")}... or a number like 5.02
  holders AAPL                              Largest 13F holders last quarter (--change new|sold)
  financials MSFT                           Quarterly statements from XBRL (--annual)
  congress NVDA                             House members' trades (--min 50k)
  query <dataset> "<lucene>"                Any dataset, any query (see: quantisnow datasets)

${bold("Stock screener", tty)}
  screen marketCap:..2b shortVolumePercent:60..   Stocks that meet every filter (--sector, --exchange, --sort, --columns)
  screen filters                            Every filter, what it means and how fresh it is (free, never counts as a call)
  stock NVDA AMD                            The same figures for tickers you name (--columns peRatio,revenue)
  mcp install claude-code --screener        Plug the screener into an AI tool, next to the SEC server or without it

${bold("Terminal", tty)}
  terminal                                  Live market screen: news wires, story reader, quotes, charts, movers, halts (signs in through your browser)
  terminal --dump --cols 160 --rows 45      Print one frame as text (add --color to keep colors)

${bold("Data feeds", tty)}
  feeds                                     Every feed: river levels, power prices, odds, flows...
  feeds river-levels KAUB                   Newest reading per key (comma-separate keys, or leave out)
  feeds river-levels KAUB --days 7          One key over time (up to 30 days)
  feeds river-levels --date 2026-11-28      Links to a full day as gzip NDJSON
  feeds funding-liquidations --follow       Live: each new record as it arrives (--json for one line each)

${bold("Account", tty)}
  usage                                     Plan, calls left, credits (free, never counts as a call)
  whoami | logout

${bold("Options", tty)}
  -n, --size <n>     Results (default 10, max 50, or 100 for screen)
  -j, --json         Raw JSON, for piping into jq
  --key <qs_...>     Use this key (or set QUANTISNOW_API_KEY)
  --no-links         Hide links under each row

Docs: https://www.quantisnow.com/sec-api   Keys: ${KEYS_URL}
`;

function openUrl(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
    return true;
  } catch {
    return false;
  }
}

function prompt(q) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) =>
    rl.question(q, (a) => {
      rl.close();
      resolve(a.trim());
    }),
  );
}

// Browser sign-in: OAuth 2.1 with PKCE and a one-off loopback redirect, the
// same flow MCP connectors use. --key (or --paste) saves an API key instead.
// `keepKey` leaves a saved API key in place (the terminal signs in through the
// browser while other commands may keep using a key); `quiet` skips the welcome.
async function login(flags, { keepKey = false, quiet = false } = {}) {
  if (!quiet && (typeof flags.key === "string" || flags.paste)) return loginWithKey(flags);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
  const reg = await fetch(`${SITE}/api/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ client_name: "Quantisnow CLI", redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!reg?.client_id) {
    server.close();
    fail("Couldn't start the sign-in. Try npx quantisnow login --paste to paste a key instead.");
  }
  const url = `${SITE}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirectUri, state, scope: "mcp", code_challenge: challenge, code_challenge_method: "S256", resource: MCP_URL })}`;
  const err = process.stderr.isTTY;
  process.stderr.write(`\nOpening your browser to sign in to Quantisnow.\nIf it doesn't open, go to:\n${cyan(url, err)}\n\n`);
  if (!flags.noBrowser) openUrl(url);
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 10 * 60_000);
    server.on("request", (req, res) => {
      const u = new URL(req.url, redirectUri);
      if (u.pathname !== "/callback") return void res.writeHead(404).end();
      const ok = u.searchParams.get("state") === state && u.searchParams.get("code");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta charset="utf-8"><title>Quantisnow CLI</title><body style="font:16px system-ui;padding:48px;max-width:520px;margin:auto">${ok ? "<h2>You're signed in.</h2><p>Go back to your terminal.</p>" : "<h2>Sign-in didn't finish.</h2><p>Run npx quantisnow login again.</p>"}</body>`);
      clearTimeout(timer);
      resolve(ok ? u.searchParams.get("code") : null);
    });
  });
  server.close();
  if (!code) fail("Sign-in was cancelled or timed out.");
  const t = await fetch(`${SITE}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: reg.client_id, code_verifier: verifier, resource: MCP_URL }),
  }).then((r) => r.json()).catch(() => null);
  if (!t?.access_token) fail(`Sign-in failed${t?.error_description ? `: ${t.error_description}` : ""}.`);
  const cfg = readConfig();
  if (!keepKey) delete cfg.apiKey;
  saveConfig({ ...cfg, oauth: { clientId: reg.client_id, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000 } });
  if (!quiet) await welcome(t.access_token);
}

async function loginWithKey(flags) {
  let key = typeof flags.key === "string" ? flags.key : null;
  if (!key) {
    process.stderr.write(`\nMake a key at ${cyan(KEYS_URL, process.stderr.isTTY)} and paste it here.\n\n`);
    if (!flags.noBrowser) openUrl(KEYS_URL);
    key = await prompt("API key (qs_...): ");
  }
  if (!KEY_RE.test(key)) fail("That doesn't look like a Quantisnow key. Keys start with qs_ and have 40 more characters.");
  const cfg = readConfig();
  delete cfg.oauth;
  await welcome(key, () => saveConfig({ ...cfg, apiKey: key }));
}

async function welcome(token, save = () => {}) {
  try {
    const { json } = await call(token, "usage", null, "GET");
    save();
    const calls = json.callsPerMonth > 0 ? `${json.callsPerMonth.toLocaleString("en-US")} calls a month` : `${Number(json.credits ?? 0).toLocaleString("en-US")} free calls left`;
    process.stderr.write(`\nSigned in. ${json.plan[0].toUpperCase()}${json.plan.slice(1)} plan, ${calls}. Saved to ${CONFIG}.\n\n`);
    process.stderr.write(`Try:\n  npx quantisnow search '"material weakness"' --forms 10-K\n  npx quantisnow insiders --min 1m\n  npx quantisnow mcp install claude-code\n\n`);
  } catch (err) {
    fail(err instanceof ApiError ? err.message : `Couldn't check the sign-in: ${err.message}`);
  }
}

async function usage(flags) {
  const key = await needKey(flags);
  try {
    const { json } = await call(key, "usage", null, "GET");
    if (flags.json) return void process.stdout.write(JSON.stringify(json, null, 2) + "\n");
    const name = bold(`${json.plan[0].toUpperCase()}${json.plan.slice(1)} plan`, tty);
    const credits = Number(json.credits ?? 0);
    if (json.callsPerMonth === 0) {
      process.stdout.write(`${name}  ${credits.toLocaleString("en-US")} free calls left.${credits === 0 ? " Pick a plan to keep going:" : " Plans:"} ${KEYS_URL}\n`);
    } else {
      const left = Math.max(0, json.callsPerMonth - json.callsThisMonth);
      process.stdout.write(
        `${name}  ${json.callsThisMonth.toLocaleString("en-US")} of ${json.callsPerMonth.toLocaleString("en-US")} calls this month, ${left.toLocaleString("en-US")} left, resets ${json.resetsOn}\n` +
          (credits > 0 ? `Credits: ${credits.toLocaleString("en-US")} (spent after the monthly calls, never expire)\n` : "") +
          `Up to ${json.requestsPerSecond} requests a second. Manage keys and plans: ${KEYS_URL}\n`,
      );
    }
  } catch (err) {
    fail(err.message);
  }
}

function size(flags) {
  return intFlag(flags.size, 10, 1, 50);
}

async function search(flags, pos) {
  const query = pos.join(" ").trim();
  if (!query) fail('What should it look for? For example: quantisnow search "reverse stock split"');
  const formTypes = typeof flags.forms === "string" ? flags.forms.split(",").map((s) => s.trim()).filter(Boolean) : typeof flags.form === "string" ? [flags.form] : undefined;
  const kinds = typeof flags.kind === "string" ? flags.kind.split(",") : undefined;
  await run(flags, "full-text", {
    query,
    formTypes,
    kinds,
    sort: flags.newest ? "newest" : typeof flags.sort === "string" ? flags.sort : undefined,
    size: size(flags),
    from: intFlag(flags.from, 0, 0),
  });
}

async function ask(flags, pos) {
  const question = pos.join(" ").trim();
  if (!question) fail('Ask something, for example: quantisnow ask "which CFOs resigned this week"');
  const key = await needKey(flags);
  try {
    const out = await call(key, "ask", { question, size: size(flags) });
    if (!flags.json) process.stderr.write(dim(`${out.json.endpoint}  ${out.json.query}\n\n`, process.stderr.isTTY));
    print(out, flags);
  } catch (err) {
    fail(err.message);
  }
}

async function query(flags, pos) {
  const [dataset, ...rest] = pos;
  const ds = DATASETS.find((d) => d.path === dataset);
  if (!ds) fail(`Pick a dataset: ${DATASETS.map((d) => d.path).join(", ")}`);
  const q = rest.join(" ").trim();
  if (!q) fail(`Add a query, for example: quantisnow query insider-trades "formType:4 AND transactionCodes:P"`);
  let sort;
  if (typeof flags.sort === "string") {
    const [field, order = "desc"] = flags.sort.split(":");
    sort = [{ [field]: { order } }];
  }
  await run(flags, ds.path, { query: q, size: size(flags), from: intFlag(flags.from, 0, 0), sort });
}

function datasets() {
  for (const d of DATASETS) process.stdout.write(`${bold(d.path.padEnd(16), tty)} ${d.about}\n`);
  process.stdout.write(`${bold("full-text".padEnd(16), tty)} Words inside filings and exhibits (quantisnow search)\n`);
  process.stdout.write(dim(`\nFields for each: https://www.quantisnow.com/sec-api\n`, tty));
}

async function shortcut(name, flags, pos) {
  const days = flags.days === undefined ? undefined : intFlag(flags.days, 30, 1, 3650);
  const min = intFlag(flags.min, 0, 0);
  let req;
  try {
    if (name === "insiders") {
      const side = flags.sells ? "sells" : flags.all ? "all" : "buys";
      req = ["insider-trades", insidersQuery({ symbol: pos[0], side, min, days: days ?? (pos[0] ? 180 : 30), form: flags.form144 ? "144" : "4" })];
    } else if (name === "filings") {
      req = ["filings", filingsQuery({ symbol: pos[0], form: typeof flags.form === "string" ? flags.form : undefined, days: days ?? 90 })];
    } else if (name === "events") {
      req = ["8-k/events", eventsQuery({ item: pos[0], symbol: pos[1], days: days ?? 30 })];
    } else if (name === "holders") {
      req = ["13f/holdings", holdersQuery({ symbol: pos[0], change: typeof flags.change === "string" ? flags.change : undefined, period: typeof flags.period === "string" ? flags.period : undefined })];
    } else if (name === "financials") {
      req = ["financials", financialsQuery({ symbol: pos[0], annual: Boolean(flags.annual) })];
    } else {
      req = ["congress/trades", congressQuery({ symbol: pos[0], days: days ?? 365, min })];
    }
  } catch (err) {
    fail(err.message);
  }
  const [path, body] = req;
  if (flags.showQuery) process.stderr.write(dim(`${path}  ${body.query}\n`, process.stderr.isTTY));
  await run(flags, path, { ...body, size: size(flags) });
}

// ---- Screener ----

// Calls one tool of the hosted screener MCP server and returns its structured result.
async function screenerTool(key, name, args = {}, retried = false) {
  let res, text;
  try {
    res = await fetch(SCREENER_SERVER.url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": UA },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    text = await res.text();
  } catch (err) {
    fail(`Couldn't reach ${SCREENER_SERVER.url}: ${err.message}`);
  }
  if (res.status === 401) {
    const fresh = !retried && !KEY_RE.test(key) ? await oauthToken(true) : null;
    if (fresh) return screenerTool(fresh, name, args, true);
    fail("Your key or sign-in wasn't accepted.\nRun npx quantisnow login to sign in again.");
  }
  let msg;
  try {
    msg = parseMcpBody(res.headers.get("content-type"), text)[0];
  } catch {
    /* not JSON */
  }
  if (!res.ok || !msg || msg.error) fail(msg?.error?.message ?? `HTTP ${res.status}`);
  if (msg.result?.isError || !msg.result?.structuredContent) fail(msg.result?.content?.[0]?.text ?? "The screener sent back nothing.");
  return msg.result.structuredContent;
}

const printJson = (value) => void process.stdout.write(JSON.stringify(value, null, 2) + "\n");
const view = (flags) => ({ color: tty, links: !flags.noLinks });

// quantisnow screen marketCap:..2b shortVolumePercent:60.. --sector Technology
// quantisnow screen filters
async function screen(flags, pos) {
  const listing = pos[0] === "filters";
  if (!listing && !pos.length && !flags.sector && !flags.exchange) {
    fail("Add a filter, for example: quantisnow screen marketCap:300m..2b shortVolumePercent:60.. --sector Technology\nEvery filter: quantisnow screen filters");
  }
  const key = await needKey(flags);
  const meta = await screenerTool(key, "list_screener_filters");
  if (listing) return flags.json ? printJson(meta) : void process.stdout.write(formatFilters(meta, view(flags)) + "\n");
  const args = screenArgs({ ...flags, filters: pos, limit: intFlag(flags.size, 10, 1, 100), offset: intFlag(flags.from, 0, 0) }, meta);
  if (flags.showQuery) process.stderr.write(dim(`screen_stocks  ${JSON.stringify(args)}\n`, process.stderr.isTTY));
  const out = await screenerTool(key, "screen_stocks", args);
  if (flags.json) return printJson(out);
  process.stdout.write(formatScreen(out, meta, view(flags)) + "\n");
}

// quantisnow stock NVDA AMD
async function stock(flags, pos) {
  const tickers = pos.flatMap((p) => p.split(",")).map((t) => t.trim()).filter(Boolean);
  if (!tickers.length) fail("Which stock? For example: quantisnow stock NVDA AMD");
  const key = await needKey(flags);
  const meta = await screenerTool(key, "list_screener_filters");
  const measures = measureNames(flags.columns, meta);
  const out = await screenerTool(key, "get_stock_measures", { tickers, ...(measures.length ? { measures } : {}) });
  if (flags.json) return printJson(out);
  process.stdout.write(formatStocks(out, meta, view(flags)) + "\n");
}

// ---- Data feeds ----

function fmtValue(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function feedRow(r) {
  const d = r.data && typeof r.data === "object" ? r.data : { value: r.data };
  const parts = Object.entries(d)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${dim(k, tty)} ${fmtValue(v)}`)
    .join("  ");
  return `${bold(String(r.key), tty)}  ${dim(String(r.ts ?? ""), tty)}\n  ${parts.length > 400 ? parts.slice(0, 400) + "..." : parts}`;
}

// Follows /v1/feeds/<slug>/stream: prints each record as it arrives and
// reconnects from the last id when a connection ends. Ctrl-C to stop.
async function followFeed(key, slug, keys, flags) {
  let after = null;
  for (;;) {
    const q = new URLSearchParams({ ...(keys ? { key: keys } : {}), ...(after ? { after } : {}) });
    let res;
    try {
      res = await fetch(`${API}/feeds/${encodeURIComponent(slug)}/stream?${q}`, { headers: { authorization: `Bearer ${key}`, accept: "text/event-stream", "user-agent": UA } });
    } catch (err) {
      process.stderr.write(dim(`Connection failed (${err.message}), retrying in 5s\n`, process.stderr.isTTY));
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        msg = (await res.json())?.error?.message ?? msg;
      } catch {
        /* not JSON */
      }
      fail(msg);
    }
    if (!after) process.stderr.write(dim(`Following ${slug}. Ctrl-C to stop.\n`, process.stderr.isTTY));
    const dec = new TextDecoder();
    let buf = "";
    let id = null;
    let event = null;
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (line.startsWith("id: ")) id = line.slice(4);
        else if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ") && event === "record") {
          const rec = JSON.parse(line.slice(6));
          process.stdout.write(flags.json ? JSON.stringify(rec) + "\n" : feedRow(rec) + "\n\n");
          if (id) after = id;
        } else if (line === "") event = null;
      }
    }
  }
}

// quantisnow feeds                       list every feed
// quantisnow feeds <slug> [key,key]      newest record per key
// quantisnow feeds <slug> <key> --days 7 one key over time
// quantisnow feeds <slug> --date YYYY-MM-DD   signed links to a day's full history
async function feeds(flags, pos) {
  const key = await needKey(flags);
  const [slug, keys] = pos;
  const get = (path) => call(key, path, null, "GET");
  try {
    if (!slug) {
      const { json } = await get("feeds");
      if (flags.json) return void process.stdout.write(JSON.stringify(json, null, 2) + "\n");
      for (const f of json.data) {
        const every = f.everySeconds >= 86400 ? "daily" : f.everySeconds >= 3600 ? `every ${Math.round(f.everySeconds / 3600)}h` : `every ${Math.round(f.everySeconds / 60)} min`;
        process.stdout.write(`${bold(f.slug.padEnd(26), tty)} ${f.name} ${dim(`(${every})`, tty)}\n`);
      }
      return void process.stdout.write(dim(`\nnpx quantisnow feeds <slug> for the newest readings. Pages: ${SITE}/data-feeds\n`, tty));
    }
    const s = encodeURIComponent(slug);
    if (flags.follow) return await followFeed(key, slug, keys, flags);
    if (typeof flags.date === "string") {
      const { json } = await get(`feeds/${s}/history?date=${encodeURIComponent(flags.date)}`);
      if (flags.json) return void process.stdout.write(JSON.stringify(json, null, 2) + "\n");
      process.stderr.write(dim(`${json.files.length} file${json.files.length === 1 ? "" : "s"}, ${json.format}${json.complete ? "" : ", day not finished yet"}. Links work for ${Math.round(json.expiresInSeconds / 60)} minutes.\n`, process.stderr.isTTY));
      for (const f of json.files) process.stdout.write(`${f.url}\n`);
      return;
    }
    if (flags.days !== undefined) {
      const days = intFlag(flags.days, 7, 1, 30);
      const q = new URLSearchParams({ days: String(days), ...(keys ? { key: keys } : {}) });
      const { json } = await get(`feeds/${s}/series?${q}`);
      if (flags.json) return void process.stdout.write(JSON.stringify(json, null, 2) + "\n");
      process.stdout.write(`${bold(`${json.feed}  ${json.key ?? ""}`, tty)}  ${dim(`last ${json.days} days, ${json.points.length} points`, tty)}\n`);
      for (const p of json.points) process.stdout.write(`${dim(String(p.ts ?? p.t ?? ""), tty)}  ${fmtValue(p.value ?? p.v ?? p.data ?? p)}\n`);
      return;
    }
    const q = new URLSearchParams({ limit: String(size(flags)), ...(keys ? { key: keys } : {}) });
    const { json } = await get(`feeds/${s}/latest?${q}`);
    if (flags.json) return void process.stdout.write(JSON.stringify(json, null, 2) + "\n");
    if (!json.data.length) return void process.stdout.write("No records yet.\n");
    process.stdout.write(json.data.map(feedRow).join("\n\n") + "\n");
  } catch (err) {
    if (err instanceof ApiError) fail(err.message);
    fail(`Couldn't reach ${API}: ${err.message}`);
  }
}

// ---- Terminal ----

// quantisnow terminal: the multi-pane market screen (src/terminal.mjs).
// --dump prints one frame as text and exits (also used when stdout is a pipe).
// The terminal is your Quantisnow account on screen, so it signs in through
// the browser (never an API key). Not signed in yet: the browser sign-in
// opens first.
async function terminal(flags) {
  let token = await oauthToken();
  if (!token) {
    process.stderr.write("\nThe terminal uses your Quantisnow account. Sign in once in your browser (free, no card).\n");
    await login(flags, { keepKey: true, quiet: true });
    token = await oauthToken();
    if (!token) fail("Sign-in didn't finish. Run npx quantisnow login, then npx quantisnow terminal.");
  }
  const dump = Boolean(flags.dump) || !process.stdout.isTTY || !process.stdin.isTTY;
  const cols = intFlag(flags.cols, process.stdout.columns || 160, 60, 400);
  const rows = intFlag(flags.rows, process.stdout.rows || 45, 16, 200);
  const { runTerminal } = await import("../src/terminal.mjs");
  await runTerminal({
    getToken: () => oauthToken(),
    refreshToken: async () => Boolean(await oauthToken(true)),
    ua: UA,
    site: SITE,
    layoutPath: join(dirname(CONFIG), "terminal.json"),
    dump,
    dumpSize: [cols, rows],
    color: Boolean(flags.color),
  });
}

// ---- MCP ----

// A stdio MCP server that forwards every JSON-RPC message to the hosted
// Streamable HTTP server. For clients that only start local commands.
// It starts without a key: the server answers initialize and tools/list for
// anyone, so clients and directories can see the tools, and a tool call
// without a key comes back as an error that says how to sign in. The key is
// read for every message, so signing in later works without a restart.
async function mcpBridge(flags) {
  const { url } = flags.screener ? SCREENER_SERVER : SEC_SERVER;
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let protocol = null;
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    queue = queue.then(async () => {
      try {
        const key = await credential(flags);
        const res = await fetch(url, {
          method: "POST",
          headers: {
            ...(key ? { authorization: `Bearer ${key}` } : {}),
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": UA,
            ...(protocol ? { "mcp-protocol-version": protocol } : {}),
          },
          body: JSON.stringify(msg),
        });
        const body = await res.text();
        if (!res.ok && msg.id !== undefined) {
          let m = `HTTP ${res.status}`;
          try {
            m = JSON.parse(body)?.error?.message ?? m;
          } catch {
            /* plain */
          }
          if (res.status === 401 && !key) m = "Not signed in to Quantisnow. Run npx quantisnow login in a terminal (free, no card), or set QUANTISNOW_API_KEY, then try again.";
          return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: m } });
        }
        for (const out of parseMcpBody(res.headers.get("content-type"), body)) {
          if (msg.method === "initialize" && out.result?.protocolVersion) protocol = out.result.protocolVersion;
          send(out);
        }
      } catch (err) {
        if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `Couldn't reach Quantisnow: ${err.message}` } });
      }
    });
  });
  rl.on("close", () => void queue.then(() => process.exit(0)));
}

function which(bin) {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function mcpInstall(flags, pos) {
  const client = pos[0];
  const server = flags.screener ? SCREENER_SERVER : SEC_SERVER;
  const { name, url } = server;
  if (!MCP_CLIENTS.includes(client)) {
    fail(`Which client? npx quantisnow mcp install <${MCP_CLIENTS.join("|")}>${flags.screener ? " --screener" : ""}\nOr add ${url} with the header "Authorization: Bearer <key>" to any MCP client.`);
  }
  const oauth = usingOAuth(flags) || flags.oauth;
  const key = oauth ? null : await needKey(flags);
  const say = (s) => process.stderr.write(s + "\n");

  if (client === "claude-code") {
    const args = ["mcp", "add", "--transport", "http", "--scope", flags.scope ?? "user", name, url, ...(key ? ["--header", `Authorization: Bearer ${key}`] : [])];
    if (which("claude") && !flags.print) {
      try {
        execFileSync("claude", ["mcp", "remove", "--scope", flags.scope ?? "user", name], { stdio: "ignore" });
      } catch {
        /* not there yet */
      }
      execFileSync("claude", args, { stdio: "inherit" });
      say(`\nDone. Start claude${key ? "" : `, run /mcp and sign in to ${name},`} then ask: "${flags.screener ? "Which tech stocks under $2 billion had over 60% short volume?" : "Which insiders bought more than $1M of stock this week?"}"`);
    } else {
      say(`Run this:\n\n  claude ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}\n`);
    }
    return;
  }

  if (client === "codex") {
    const path = join(homedir(), ".codex", "config.toml");
    const block = `\n[mcp_servers.${name}]\ncommand = "npx"\nargs = [${server.args.map((a) => JSON.stringify(a)).join(", ")}]\n${key ? `env = { QUANTISNOW_API_KEY = "${key}" }\n` : ""}`;
    const have = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (have.includes(`[mcp_servers.${name}]`)) return say(`${path} already has a ${name} server. Edit it there to change the key.`);
    if (flags.print) return say(`Add to ${path}:\n${block}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, have + block);
    return say(`Added ${name} to ${path}. Restart Codex.`);
  }

  if (client === "vscode") {
    const entry = { name, ...httpEntry(key, server) };
    if (which("code") && !flags.print) {
      execFileSync("code", ["--add-mcp", JSON.stringify(entry)], { stdio: "inherit" });
      return say(`Added ${name} to VS Code. Open Copilot Chat in Agent mode and ask ${flags.screener ? "it to screen stocks" : "about any SEC filing"}.`);
    }
    return say(`Add to .vscode/mcp.json under "servers":\n\n${JSON.stringify({ servers: { [name]: httpEntry(key, server) } }, null, 2)}\n`);
  }

  const path = configPath(client, { home: homedir(), appData: process.env.APPDATA ?? "" });
  let existing = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8") || "{}");
    } catch {
      fail(`${path} isn't valid JSON, so it was left alone. Fix it, or add this under "mcpServers":\n${JSON.stringify({ [name]: client === "claude-desktop" ? stdioEntry(key, server) : httpEntry(key, server) }, null, 2)}`);
    }
  }
  const next = mergeConfig(client, existing, key, server);
  if (flags.print) return say(`${path}:\n\n${JSON.stringify(next, null, 2)}`);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) writeFileSync(`${path}.bak`, readFileSync(path));
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n");
  const names = { "claude-desktop": "Claude Desktop", cursor: "Cursor", windsurf: "Windsurf", gemini: "Gemini CLI" };
  say(`Added ${name} to ${path}${existsSync(`${path}.bak`) ? ` (old file kept as ${path}.bak)` : ""}.`);
  say(`Restart ${names[client]} and ask: "${flags.screener ? "Which stocks have more than 20% of their shares sold short?" : "Show me 8-Ks filed this week where a CFO resigned."}"`);
}

// ---- Main ----

const BOOLS = ["follow", "json", "help", "sells", "all", "annual", "newest", "print", "noLinks", "noBrowser", "showQuery", "form144", "version", "paste", "oauth", "dump", "color", "screener", "includeThin"];

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, pos } = parseArgs(rest, BOOLS);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return void process.stdout.write(HELP);
  if (cmd === "--version" || cmd === "-v" || cmd === "version") return void process.stdout.write(`${VERSION}\n`);
  if (flags.help) return void process.stdout.write(HELP);
  switch (cmd) {
    case "login":
      return login(flags);
    case "logout": {
      const cfg = readConfig();
      const refresh = cfg.oauth?.refreshToken;
      if (refresh) await fetch(`${SITE}/api/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: refresh }) }).catch(() => null);
      delete cfg.apiKey;
      delete cfg.oauth;
      saveConfig(cfg);
      return void process.stderr.write(`Signed out. Removed the saved sign-in from ${CONFIG}.\n`);
    }
    case "whoami": {
      if (usingOAuth(flags)) return void process.stdout.write(`Signed in through the browser (${CONFIG})\n`);
      const key = await credential(flags);
      return void process.stdout.write(key ? `${maskKey(key)} (${flags.key ? "--key" : process.env.QUANTISNOW_API_KEY ? "QUANTISNOW_API_KEY" : CONFIG})\n` : "Not signed in. Run npx quantisnow login.\n");
    }
    case "usage":
      return usage(flags);
    case "search":
    case "fts":
      return search(flags, pos);
    case "ask":
      return ask(flags, pos);
    case "query":
      return query(flags, pos);
    case "datasets":
      return datasets();
    case "insiders":
    case "filings":
    case "events":
    case "holders":
    case "financials":
    case "congress":
      return shortcut(cmd, flags, pos);
    case "screen":
    case "screener":
      return screen(flags, pos);
    case "stock":
    case "stocks":
      return stock(flags, pos);
    case "terminal":
    case "term":
      return terminal(flags);
    case "feeds":
    case "feed":
      return feeds(flags, pos);
    case "mcp":
      if (pos[0] === "install" || pos[0] === "add") return mcpInstall(flags, pos.slice(1));
      if (pos[0] === "url") return void process.stdout.write(`${flags.screener ? SCREENER_SERVER.url : MCP_URL}\n`);
      return mcpBridge(flags);
    default:
      fail(`Unknown command "${cmd}". Run npx quantisnow help.`);
  }
}

main().catch((err) => fail(err?.message ?? String(err)));
