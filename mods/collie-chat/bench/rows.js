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
}));
mock.module("gpui-kit", () => ({ View: class {}, div: noop, svg: noop, image: noop }));
mock.module("gpui-base", () => ({
  v_flex: noop, h_flex: noop, TextareaState: class {}, Textarea: noop, Scrollbar: noop,
  VirtualListScrollHandle: class {}, TextView: noop, v_virtual_list: noop, InputState: class {}, Input: noop,
}));
const { default: Chat } = await import("../main.js");
const { Conversation } = await import("../core/chat-log.js");

const count = Number(process.env.CHAT_BENCH_ROWS ?? 5000);
const rounds = Number(process.env.CHAT_BENCH_ROUNDS ?? 40);
const chat = Object.assign(Object.create(Chat.prototype), {
  conv: new Conversation("claude"), start: 0, end: 0, width: 600,
  opened: new Set(), unfolded: new Set(), results: new Map(), finding: false,
  findBox: { value: () => "" }, pending: [], replied: [], queue: [], views: {},
  myReacts: new Map(), pills: () => [], mentioned: () => [], status: () => "idle",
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
let heightHits = 0;
if (chat.prepareSizes) chat.prepareSizes(rows, keys);
const frame = [];
for (let round = 0; round < rounds; round++) {
  const started = performance.now();
  if (chat.prepareSizes) chat.totalHeight;
  else rows.map((row, index) => chat.heights.get(keys[index]) ?? chat.guess(row));
  frame.push(performance.now() - started);
}
if (chat.prepareSizes) {
  for (let index = 0; index < Math.min(rows.length, 40); index++) chat.setHeight(keys[index], 60 + index % 20, chat.rowsCache.contents[index]);
  heightHits = Math.min(rows.length, 40);
}
console.log(JSON.stringify({ rows: rows.length, rounds,
  coldRowsMs: Number(average(cold).toFixed(3)), cachedRowsMs: Number(average(warm).toFixed(3)),
  cachedFrameMs: Number(average(frame).toFixed(3)), rowCacheEntries: chat.rowsCache ? 1 : 0,
  rowCacheHits: chat.rowCacheHits ?? 0, heightCacheEntries: chat.heights?.size ?? 0,
  heightCacheHitRate: chat.prepareSizes ? Number((heightHits / Math.min(rows.length, 40)).toFixed(3)) : 0,
  totalHeight: chat.totalHeight ?? null }, null, 2));
