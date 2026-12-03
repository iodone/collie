import { describe, expect, mock, test } from "bun:test";

const noop = () => {};
const stores = {};
mock.module("herdr", () => ({
  focused: () => null, props: () => ({}), run: noop, theme: () => ({}), home: () => "/home",
  hc: async () => ({ stdout: "{}" }), exec: async () => ({}), shared: (key) => stores[key],
  setShared: (key, value) => { stores[key] = value; }, watchFolder: async () => {},
  window: () => null, settings: () => ({}), playSound: noop, notify: noop,
  appHome: () => "/app", readTextFile: async () => null, writeTextFile: async () => {},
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
    expect(cached).toEqual(chat.buildRows());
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
  });
});
