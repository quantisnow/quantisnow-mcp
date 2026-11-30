import assert from "node:assert/strict";
import { test } from "node:test";
import {
  brailleChart,
  clip,
  closePane,
  countdown,
  fit,
  neighbour,
  parseCommand,
  placePanes,
  presetTabs,
  resizePane,
  splitPane,
  splitSizes,
  stamp,
  textWidth,
  validLayout,
  wrap,
} from "../src/tui.mjs";

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("textWidth counts wide characters as two columns", () => {
  assert.equal(textWidth("abc"), 3);
  assert.equal(textWidth("日本"), 4);
  assert.equal(textWidth("é"), 1);
});

test("clip and fit keep an exact width", () => {
  assert.equal(clip("Apple raises guidance", 10), "Apple rai~");
  assert.equal(clip("short", 10), "short");
  const line = fit([["AAPL", "\x1b[1m"], [" up 3%", ""]], 8);
  assert.equal(textWidth(strip(line)), 8);
  assert.equal(strip(line), "AAPL up~");
  assert.equal(strip(fit([["ab"]], 5)), "ab   ");
});

test("wrap breaks on words and splits long words", () => {
  assert.deepEqual(wrap("the quick brown fox", 9), ["the quick", "brown fox"]);
  assert.ok(wrap("abcdefghijklmnop", 5).every((l) => textWidth(l) <= 5));
});

test("splitSizes fills the total and respects minimums", () => {
  const out = splitSizes(100, [38, 34, 28]);
  assert.equal(out.reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(splitSizes(20, [95, 5], 4), [16, 4]);
});

test("every preset tab tiles the screen with no gaps", () => {
  for (const tab of presetTabs()) {
    assert.ok(validLayout(tab.root));
    const rects = placePanes(tab.root, 0, 2, 160, 40);
    const area = rects.reduce((a, r) => a + r.w * r.h, 0);
    assert.equal(area, 160 * 40);
    for (const r of rects) assert.ok(r.w >= 12 && r.h >= 4, `${r.pane.kind} ${r.w}x${r.h}`);
  }
});

test("resize, split and close change the tree", () => {
  const root = presetTabs()[0].root;
  const rects = placePanes(root, 0, 0, 160, 40);
  const news = rects[0];
  const before = placePanes(root, 0, 0, 160, 40)[0].w;
  assert.ok(resizePane(root, news.path, "h", 5));
  assert.ok(placePanes(root, 0, 0, 160, 40)[0].w > before);
  const count = rects.length;
  const grown = splitPane(root, news.path, "v", { id: "x", kind: "quote" });
  assert.equal(placePanes(grown, 0, 0, 160, 40).length, count + 1);
  const xPath = placePanes(grown, 0, 0, 160, 40).find((r) => r.pane.id === "x").path;
  const shrunk = closePane(grown, xPath);
  assert.equal(placePanes(shrunk, 0, 0, 160, 40).length, count);
  assert.ok(validLayout(shrunk));
});

test("neighbour finds the pane to the right and below", () => {
  const rects = placePanes(presetTabs()[0].root, 0, 0, 160, 40);
  const news = rects[0];
  assert.equal(neighbour(rects, news, "right").pane.kind, "story");
  assert.equal(neighbour(rects, news, "down").pane.kind, "news");
  assert.equal(neighbour(rects, news, "left"), null);
});

test("brailleChart draws a rising line bottom-left to top-right", () => {
  const rows = brailleChart([1, 2, 3, 4, 5, 6, 7, 8], 8, 3);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => [...r].length === 8));
  assert.notEqual(rows[2][0], " ");
  assert.notEqual(rows[0][7], " ");
  assert.equal(rows[0][0], " ");
});

test("parseCommand reads tickers, pane codes and tabs", () => {
  assert.deepEqual(parseCommand("aapl"), { cmd: "ticker", ticker: "AAPL", kind: null });
  assert.deepEqual(parseCommand("NVDA GP"), { cmd: "ticker", ticker: "NVDA", kind: "chart" });
  assert.deepEqual(parseCommand("MOV"), { cmd: "pane", kind: "movers" });
  assert.deepEqual(parseCommand("Q"), { cmd: "pane", kind: "quote" });
  assert.deepEqual(parseCommand("2"), { cmd: "tab", tab: 1 });
  assert.deepEqual(parseCommand("quit"), { cmd: "quit" });
  assert.equal(parseCommand("  "), null);
});

test("countdown and stamp format times", () => {
  assert.equal(countdown(431), "7:11");
  assert.equal(countdown(0), "0:00");
  const now = Date.parse("2026-11-27T15:00:00Z");
  assert.equal(stamp("2026-11-27T14:31:00Z", now), "09:31");
  assert.equal(stamp("2026-11-20T14:31:00Z", now), "Nov 20");
  assert.equal(stamp("2026-11-27 14:31:00.000000", now), "09:31");
});
