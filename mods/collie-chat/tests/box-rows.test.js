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
mock.restore();

// The composer's height: the words' rows plus one spare, up to 16; past that it shows 16 and
// scrolls. The cap is what decides whether a long draft can be read without scrolling.
const sized = (rows) => {
  const calls = [];
  const chat = Object.create(Chat.prototype);
  Object.assign(chat, {
    lineH: 20, textH: 20 * rows, boxKey: null, boxRows: 0, boxSpare: false, pinned: false, stick: false,
    box: { set_rows: (n) => calls.push(n) },
  });
  chat.sizeBox();
  return { calls, chat };
};

describe("the composer's height", () => {
  test("grows with the words, one spare row", () => {
    expect(sized(5).calls).toEqual([6]);
  });

  test("sixteen rows still get the spare one", () => {
    const { calls, chat } = sized(16);
    expect(calls).toEqual([17]);
    expect(chat.boxSpare).toBe(true);
  });

  test("past sixteen it shows sixteen and scrolls", () => {
    const { calls, chat } = sized(24);
    expect(calls).toEqual([16]);
    expect(chat.boxSpare).toBe(false);
  });

  test("an unchanged size asks the box for nothing", () => {
    const { calls, chat } = sized(5);
    chat.sizeBox();
    expect(calls).toEqual([6]);
  });
});
