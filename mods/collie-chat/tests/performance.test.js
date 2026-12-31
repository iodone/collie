import { describe, expect, mock, test } from "bun:test";

const noop = () => {};
mock.module("herdr", () => ({
  focused: () => null, props: () => ({}), run: noop, theme: () => ({}), home: () => "/home",
  hc: async () => ({ stdout: "{}" }), exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  shared: () => null, setShared: noop, watchFolder: async () => {},
  window: () => null, settings: () => ({}), playSound: noop, notify: noop,
  appHome: () => "/app", readTextFile: async () => null, writeTextFile: async () => {},
  nextCommand: async () => null, openOverlay: noop, knownAgents: () => [], machines: () => [],
  agents: () => [], panes: () => [], terminals: () => [], spaces: () => [],
  // The Inbox shell main.js also loads asks for these.
  closeOverlay: noop, layout: () => ({}), checking: () => false,
}));
const element = () => {
  const value = { id(value) { this.name = value; return this; }, child(child) { this.kid = child; return this; } };
  for (const method of ["absolute", "top", "left", "w", "h", "overflow_hidden", "opacity", "w_full", "children", "flex_none"])
    value[method] = function (...args) { if (method === "children") this.children = args[0]; return this; };
  value.on_size_change = function (fn) { this.measure = fn; return this; };
  return value;
};
mock.module("gpui-kit", () => ({ View: class {}, div: element, svg: noop, image: noop }));
mock.module("gpui-base", () => ({
  v_flex: element, h_flex: noop, TextareaState: class {}, Textarea: noop, Scrollbar: noop,
  ScrollHandle: class {}, VirtualListScrollHandle: class {}, TextView: noop, v_virtual_list: noop, InputState: class {}, Input: noop,
}));

const { default: Chat } = await import("../main.js");
const { Conversation } = await import("../core/chat-log.js");
const { FrameNotify } = await import("../core/frame-notify.js");
mock.restore();

function rowChat() {
  const chat = Object.create(Chat.prototype);
  return Object.assign(chat, {
    conv: new Conversation("claude"), start: 0, end: 1, width: 600,
    opened: new Set(), unfolded: new Set(), results: new Map(),
    finding: false, findBox: { value: () => "" }, pending: [], replied: [], queue: [],
    views: {}, myReacts: new Map(), pills: () => [], mentioned: () => [],
    status: () => "idle", newsLines: () => ({ inline: new Map(), extra: [] }),
    loadAskEnds: noop, askEnds: [], workerTasks: () => new Map(), assistant: () => null,
    timelineCards: () => [], note: null, t: null,
    taskSig: () => "",
  });
}

function addMessage(chat, text = "hello") {
  chat.conv.feed([{ off: chat.end++, kind: "L", data: JSON.stringify({
    type: "assistant", timestamp: new Date(1700000000000 + chat.end).toISOString(),
    message: { role: "assistant", content: [{ type: "text", text }] },
  }) }]);
}

describe("conversation row derivation stays correct when cached", () => {
  test("feed advances the version, including an empty read", () => {
    const conversation = new Conversation("claude");
    expect(conversation.version).toBe(0);
    conversation.feed([]);
    conversation.feed([]);
    expect(conversation.version).toBe(2);
  });

  test("a hit is identical to an uncached derivation and returns the same array", () => {
    const chat = rowChat();
    addMessage(chat);
    const cached = chat.rows();
    expect(chat.rows()).toBe(cached);
    expect(cached).toEqual(chat.spaced(chat.buildRows()));
    expect(chat.rowCacheHits).toBe(1);
  });

  test("conversation, width bucket, opened, Find, card, fold and paging changes invalidate", () => {
    const chat = rowChat();
    addMessage(chat, "a long message " + "word ".repeat(200));
    const initial = chat.rows();
    addMessage(chat, "next");
    expect(chat.rows()).not.toBe(initial);

    let before = chat.rows();
    chat.width += 8;
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.opened.add("details");
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.finding = true;
    chat.findBox.value = () => "word";
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.timelineCards = () => [{ id: "card:1", at: 1, strips: [{ key: "title", kind: "title", text: "Question" }] }];
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.unfolded.add(chat.conv.items[0].id);
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.start = 10;
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.end++;
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.pending.push({ id: "pending:1", text: "waiting", files: [] });
    expect(chat.rows()).not.toBe(before);
    before = chat.rows();
    chat.replied.push({ id: "reply:1", text: "answer" });
    expect(chat.rows()).not.toBe(before);
  });

  test("working to idle and a replacement conversation never reuse stale rows", () => {
    const chat = rowChat();
    addMessage(chat, "first");
    chat.status = () => "working";
    addMessage(chat, "next");
    const working = chat.rows();
    chat.status = () => "idle";
    const idle = chat.rows();
    expect(idle).not.toBe(working);
    expect(idle).toEqual(chat.spaced(chat.buildRows()));
    expect(idle.some((row) => row.kind === "band")).toBe(true);
    chat.conv = new Conversation("claude");
    chat.convGeneration = (chat.convGeneration ?? 0) + 1;
    chat.conv.version = 2;
    expect(chat.rows()).not.toBe(idle);
  });

  test("same-sized card text and option state changes invalidate rows", () => {
    const chat = rowChat();
    const strip = { key: "choice", kind: "option", label: "Same", on: false };
    chat.timelineCards = () => [{ id: "card:1", at: 1, strips: [strip] }];
    const before = chat.rows();
    strip.on = true;
    expect(chat.rows()).not.toBe(before);
    strip.label = "Some";
    expect(chat.rows()).not.toBe(before);
  });

  test("task chip and task-news content changes invalidate rows", () => {
    const chat = rowChat();
    chat.conv.feed([{ off: chat.end++, kind: "L", data: JSON.stringify({ type: "user", timestamp: 1699999999000,
      message: { role: "user", content: "hello" } }) }]);
    chat.conv.feed([{ off: chat.end++, kind: "L", data: JSON.stringify({ type: "user", timestamp: 1700000000000,
      message: { role: "user", content: "See COLL-1" } }) }]);
    const before = chat.rows();
    chat.tasks = [{ id: 1, ref: "COLL-1", title: "One" }];
    const withChip = chat.rows();
    expect(withChip).not.toBe(before);
    chat.tasks[0].title = "Two";
    expect(chat.rows()).not.toBe(withChip);
    expect(Chat.prototype.taskSig.call({ spaceTasks: [{ ref: "A", title: "One" }] }))
      .not.toBe(Chat.prototype.taskSig.call({ spaceTasks: [{ ref: "A", title: "Two" }] }));
  });
});

describe("conversation measurement is bounded and incremental", () => {
  function measuredChat() {
    const chat = rowChat();
    return Object.assign(chat, { heights: new Map(), measuredAt: new Map(), measureContent: new Map(),
      measureQueue: new Set(), currentRows: [], currentKeys: [], sizes: [], rowOffsets: [], totalHeight: 0 });
  }

  test("streaming text keeps one key while changed content requests measurement", () => {
    const chat = measuredChat();
    chat.status = () => "working";
    chat.conv.items = [{ kind: "agent", id: "a1", text: "one" }];
    const before = chat.key(chat.conv.items[0]);
    chat.conv.items[0].text += " two";
    expect(chat.key(chat.conv.items[0])).toBe(before);
    chat.status = () => "idle";
    expect(chat.key(chat.conv.items[0])).toBe(before);
    expect(chat.rowContent(chat.conv.items[0])).not.toBe(chat.rowContent({ ...chat.conv.items[0], text: "one" }));
  });

  test("a measured row updates its size and total by the difference", () => {
    const chat = measuredChat();
    chat.currentRows = [{ kind: "agent", id: "a1", text: "one" }];
    chat.currentKeys = ["a1"];
    chat.currentIndexes = new Map([["a1", 0]]);
    chat.sizes = [40];
    chat.rowOffsets = [0, 40];
    chat.offsetPrefix = 1;
    chat.totalHeight = 40;
    chat.setHeight("a1", 72, "one");
    expect(chat.sizes).toEqual([72]);
    expect(chat.offsetAt(1)).toBe(72);
    expect(chat.totalHeight).toBe(72);
    chat.setHeight("a1", 52, "one changed");
    expect(chat.totalHeight).toBe(52);
  });

  test("prepareSizes reuses unchanged rows and guesses only what changed", () => {
    const chat = measuredChat();
    const rows = [{ kind: "agent", id: "a1", text: "one" }, { kind: "agent", id: "a2", text: "two" }];
    const keys = ["a1", "a2"];
    chat.prepareSizes(rows, keys);
    const firstSize = chat.sizes[0], secondSize = chat.sizes[1];
    const guess = chat.guess.bind(chat);
    let calls = 0;
    chat.guess = (row) => { calls++; return guess(row); };
    rows[1].text = "two ".repeat(400);
    chat.prepareSizes([...rows], keys);
    expect(calls).toBe(1);
    expect(chat.sizes[0]).toBe(firstSize);
    expect(chat.sizes[1]).toBeGreaterThan(secondSize);
  });

  test("an interrupted prepareSizes keeps the previous sizes table whole", () => {
    const chat = measuredChat();
    const rows = [{ kind: "agent", id: "a1", text: "one" }, { kind: "agent", id: "a2", text: "two" }];
    chat.prepareSizes(rows, ["a1", "a2"]);
    const before = chat.sizes;
    const height = chat.totalHeight;
    const next = [{ kind: "agent", id: "b1", text: "three" }, { kind: "agent", id: "b2", text: "four" }, { kind: "agent", id: "b3", text: "five" }];
    const guess = chat.guess.bind(chat);
    let calls = 0;
    chat.guess = (row) => { if (++calls === 2) throw new Error("stopped mid-render"); return guess(row); };
    expect(() => chat.prepareSizes(next, ["b1", "b2", "b3"])).toThrow("stopped mid-render");
    expect(chat.currentRows).toBe(rows);
    expect(chat.sizes).toBe(before);
    expect(chat.sizes.every(Number.isFinite)).toBe(true);
    expect(chat.rowOffsets).toHaveLength(rows.length + 1);
    expect(chat.totalHeight).toBe(height);
    // The draw's skip check must see that the new rows are not prepared yet.
    expect(chat.currentRows !== next || chat.sizes.length !== next.length).toBe(true);
  });

  test("native numeric view height does not replace cached row-height lookup", () => {
    const chat = measuredChat();
    chat.height = 480;
    chat.heights.set("a1", 72);
    chat.prepareSizes([{ kind: "agent", id: "a1", text: "one" }], ["a1"]);
    expect(chat.sizes).toEqual([72]);
    expect(chat.totalHeight).toBe(72);
    expect(chat.height).toBe(480);
  });

  test("LRU never evicts a visible row and is capped at twice the row count", () => {
    const chat = measuredChat();
    chat.currentRows = Array.from({ length: 3 }, (_, index) => ({ id: `r${index}` }));
    chat.currentKeys = chat.currentRows.map((row) => row.id);
    chat.range = { start: 0, end: 1 };
    for (let index = 0; index < 10; index++) chat.setHeight(`r${index}`, 20, "same", new Set(["r8"]));
    expect(chat.heights.size).toBeLessThanOrEqual(6);
    expect(chat.heights.has("r8")).toBe(true);
    expect(chat.measuredAt.size).toBe(chat.heights.size);
    expect(chat.measureContent.size).toBe(chat.heights.size);
  });

  test("only an eight-pixel bucket change resets heights and scales estimates", () => {
    const chat = measuredChat();
    chat.heightsFor = 75;
    chat.heights.set("a1", 100);
    chat.currentRows = [];
    chat.currentKeys = [];
    chat.resetHeights(76 / 75);
    expect(chat.heights.size).toBe(0);
    expect(chat.estimates.get("a1")).toBeCloseTo(101.333, 2);
    chat.resetHeights();
    expect(chat.heights.size).toBe(0);
  });
});

describe("log notifications coalesce without delaying input handlers", () => {
  test("one view gets at most one notification next frame", () => {
    const queue = [];
    const notifications = [];
    const context = { timer: { after: (_ms, fn) => queue.push(fn) } };
    const view = {};
    const notifier = new FrameNotify();
    notifier.schedule(context, view);
    notifier.schedule(context, view);
    notifier.schedule(context, view);
    expect(queue).toHaveLength(1);
    queue.shift()({ notify: () => notifications.push("frame") });
    expect(notifications).toEqual(["frame"]);
  });
});

describe("the measurement queue follows the viewport", () => {
  test("scrolling back offers visible unmeasured rows again", () => {
    const chat = rowChat();
    const rows = Array.from({ length: 100 }, (_, index) => ({ kind: "agent", id: `a${index}`, text: `Message ${index}` }));
    const keys = rows.map((row) => chat.key(row));
    Object.assign(chat, { heights: new Map(), measuredAt: new Map(), measureContent: new Map(),
      measureQueue: new Set(), currentRows: rows, currentKeys: keys, listH: 800, measureGen: 0 });
    chat.frameNotify = new FrameNotify();
    chat.sizes = new Array(rows.length).fill(40);
    chat.rowOffsets = new Array(rows.length + 1).fill(0);
    chat.totalHeight = rows.length * 40;
    const measured = [];
    chat.row = noop;
    const boxes = () => {
      const tree = chat.measurer(rows, keys, {});
      return tree.kid.children;
    };
    chat.range = { start: 80, end: 100 };
    for (const box of boxes()) {
      const index = Number(box.name.split("-").at(-1));
      measured.push(index);
      box.measure({ height: 40 }, { timer: { after: noop }, notify: noop });
    }
    chat.range = { start: 0, end: 20 };
    const visible = boxes();
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.map((box) => box.name)).toContain(`m0-${keys[0]}`);
  });
});
