import { mock } from "bun:test";
import { performance } from "node:perf_hooks";

const noop = () => {};
mock.module("herdr", () => ({
  focused: () => null, props: () => ({}), run: noop, theme: () => ({}), home: () => "/home",
  hc: async () => ({ stdout: "{}" }), exec: async () => ({}), shared: () => null, setShared: noop,
  watchFolder: async () => {}, window: () => null, settings: () => ({}), playSound: noop,
  notify: noop, appHome: () => "/app", readTextFile: async () => null, writeTextFile: async () => {},
  nextCommand: async () => null, openOverlay: noop, knownAgents: () => [], machines: () => [],
  agents: () => [], panes: () => [], terminals: () => [], spaces: () => [],
  // The Inbox shell main.js also loads asks for these.
  closeOverlay: noop, layout: () => ({}), checking: () => false,
}));
mock.module("gpui-kit", () => ({ View: class {}, div: element, svg: noop, image: noop }));
mock.module("gpui-base", () => ({
  v_flex: element, h_flex: noop, TextareaState: class {}, Textarea: noop, Scrollbar: noop,
  ScrollHandle: class {}, VirtualListScrollHandle: class {}, TextView: noop, v_virtual_list: noop, InputState: class {}, Input: noop,
}));
const { default: Chat } = await import("../main.js");
const { Conversation } = await import("../core/chat-log.js");

function element() {
  const value = { id() { return this; }, child() { return this; }, on_size_change() { return this; } };
  for (const method of ["absolute", "top", "left", "w", "h", "overflow_hidden", "opacity", "w_full", "children", "flex_none"]) value[method] = () => value;
  return value;
}

const count = Number(process.env.CHAT_BENCH_ROWS ?? 5000);
const rounds = Number(process.env.CHAT_BENCH_ROUNDS ?? 40);
const chat = Object.assign(Object.create(Chat.prototype), {
  conv: new Conversation("claude"), start: 0, end: 0, width: 600,
  opened: new Set(), unfolded: new Set(), results: new Map(), finding: false,
  findBox: { value: () => "" }, pending: [], replied: [], queue: [], views: {},
  myReacts: new Map(), pills: () => [], mentioned: () => [], status: () => "idle",
  taskSig: () => "", tasks: [], row: () => element(), range: { start: 0, end: 20 }, listH: 800,
  newsLines: () => ({ inline: new Map(), extra: [] }), loadAskEnds: noop, askEnds: [],
  workerTasks: () => new Map(), assistant: () => null, timelineCards: () => [], note: null, t: null,
});
for (let index = 0; index < count / 2; index++) {
  for (const [type, text] of [["user", `Question ${index}`], ["assistant", `Answer ${index}: ${"streamed words ".repeat(30)}`]]) {
    chat.conv.feed([{ off: chat.end++, kind: "L", data: JSON.stringify({ type, timestamp: 1700000000000 + chat.end,
      message: { role: type, content: type === "user" ? text : [{ type: "text", text }] } }) }]);
  }
}
Object.assign(chat, { heights: new Map(), measuredAt: new Map(), measureContent: new Map(),
  measureQueue: new Set(), currentRows: [], currentKeys: [], sizes: [], rowOffsets: [], offsetPrefix: 0,
  totalHeight: 0, heightReads: 0, heightHits: 0 });

const cold = [];
for (let round = 0; round < rounds; round++) {
  chat.conv.version++;
  const started = performance.now();
  chat.rows();
  cold.push(performance.now() - started);
}
chat.rows();
const warm = [];
for (let round = 0; round < rounds; round++) {
  const started = performance.now();
  chat.rows();
  warm.push(performance.now() - started);
}
const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const rows = chat.rows();
const keys = chat.rowsCache?.keys ?? rows.map((row) => chat.key(row));
if (chat.prepareSizes) {
  for (let index = 0; index < 40; index++) chat.setHeight(keys[index], 60 + index % 20, chat.rowContent(rows[index]));
}
const heightReadsBefore = chat.heightReads ?? 0;
const heightHitsBefore = chat.heightHits ?? 0;
const frame = [];
for (let round = 0; round < rounds; round++) {
  const started = performance.now();
  chat.rows();
  if (chat.prepareSizes) {
    const current = chat.rows();
    if (chat.currentRows !== current || round === 0) chat.prepareSizes(current, chat.rowsCache.keys);
    chat.measurer(current, chat.rowsCache.keys, {});
  } else {
    const nextKeys = chat.rows().map((row) => chat.key(row));
    const sizes = chat.rows().map((row, index) => chat.heights.get(nextKeys[index]) ?? chat.guess(row));
    sizes.reduce((sum, value) => sum + value, 0);
  }
  frame.push(performance.now() - started);
}
const streaming = [];
const streamingRows = [];
const streamingSizes = [];
for (let round = 0; round < rounds && chat.prepareSizes; round++) {
  const last = chat.conv.items.at(-1);
  const started = performance.now();
  last.text += " token";
  chat.conv.version++;
  const next = chat.rows();
  const afterRows = performance.now();
  chat.prepareSizes(next, chat.rowsCache.keys);
  const afterSizes = performance.now();
  streaming.push(afterSizes - started);
  streamingRows.push(afterRows - started);
  streamingSizes.push(afterSizes - afterRows);
}
const reads = (chat.heightReads ?? 0) - heightReadsBefore;
const hits = (chat.heightHits ?? 0) - heightHitsBefore;
process.stdout.write(`${JSON.stringify({ rows: rows.length, rounds,
  coldRowsMs: Number(average(cold).toFixed(3)), cachedRowsMs: Number(average(warm).toFixed(3)),
  cachedFrameMs: Number(average(frame).toFixed(3)), rowCacheEntries: chat.rowsCache ? 1 : 0,
  rowCacheHits: chat.rowCacheHits ?? 0, heightCacheEntries: chat.heights?.size ?? 0,
  heightCacheHitRate: reads ? Number((hits / reads).toFixed(3)) : null,
  streamingFrameMs: streaming.length ? Number(average(streaming).toFixed(3)) : null,
  streamingRowsMs: streamingRows.length ? Number(average(streamingRows).toFixed(3)) : null,
  streamingSizesMs: streamingSizes.length ? Number(average(streamingSizes).toFixed(3)) : null,
  totalHeight: chat.totalHeight ?? null }, null, 2)}\n`);
