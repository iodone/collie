import { describe, expect, mock, test } from "bun:test";

const noop = () => {};
mock.module("herdr", () => ({
  focused: () => null, props: () => ({}), run: noop, theme: () => ({}), home: () => "/home",
  hc: async () => ({ stdout: "{}" }), exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  shared: () => null, setShared: noop, watchFolder: async () => {},
  window: () => null, settings: () => ({ font_family: "JetBrains Mono" }), playSound: noop, notify: noop,
  appHome: () => "/app", readTextFile: async () => null, writeTextFile: async () => {},
  nextCommand: async () => null, openOverlay: noop, knownAgents: () => [], machines: () => [],
  agents: () => [], panes: () => [], terminals: () => [], spaces: () => [],
  closeOverlay: noop, layout: () => ({}), checking: () => false,
}));

// A chainable element that keeps its children, so a row's rendered tree can be walked.
function node(kind = "div", meta = {}) {
  const kids = [];
  const el = {
    kind, meta, kids, calls: {},
    id(value) { el.meta.id = value; return proxy; },
    child(c) { if (c !== undefined && c !== null) kids.push(c); return proxy; },
    children(list) { for (const c of list ?? []) if (c !== undefined && c !== null) kids.push(c); return proxy; },
  };
  const proxy = new Proxy(el, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "then") return undefined;
      return (...args) => {
        (target.calls[prop] ??= []).push(args);
        if (prop === "selectable") target.meta.selectable = args[0] ?? true;
        if (prop === "on_selection_change") target.meta.onSelectionChange = args[0];
        if (prop === "on_click") target.meta.onClick = args[0];
        if (prop === "on_mouse_down") target.meta.onMouseDown = args[0];
        if (prop === "when") { const [cond, fn] = args; if (cond) return fn(proxy) ?? proxy; }
        return proxy;
      };
    },
  });
  return proxy;
}

const TextView = {
  markdown(id, markdown) { return node("textview", { id, markdown }); },
  html(id, html) { return node("textview", { id, html }); },
};
mock.module("gpui-kit", () => ({
  View: class {}, div: () => node("div"), svg: () => node("svg"), image: () => node("image"),
}));
mock.module("gpui-base", () => ({
  v_flex: () => node("vflex"), h_flex: () => node("hflex"),
  TextareaState: class {}, Textarea: noop,
  Scrollbar: { vertical: () => node("scrollbar"), new: () => node("scrollbar") },
  ScrollHandle: { new: () => ({ release: () => true, offset: () => ({ x: 0, y: 0 }), viewport_size: () => ({ width: 600, height: 400 }), scroll_to_item: noop }) },
  VirtualListScrollHandle: { new: () => ({ release: () => true, offset: () => ({ x: 0, y: 0 }), scroll_to_item: noop }) },
  v_virtual_list: () => node("list"),
  TextView, InputState: class {}, Input: noop,
}));

const { default: Chat } = await import("../main.js");
mock.restore();

function textViews(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (value.kind === "textview") out.push(value);
  for (const child of value.kids ?? []) textViews(child, out);
  return out;
}

function clickables(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (value.meta?.onClick) out.push(value);
  for (const child of value.kids ?? []) clickables(child, out);
  return out;
}

function chatFor(rows = [], extra = {}) {
  const offsets = [0];
  for (let index = 0; index < rows.length; index++) offsets.push(offsets[index] + 100);
  return Object.assign(Object.create(Chat.prototype), {
    width: 600, sizes: rows.map(() => 100), rowOffsets: offsets, offsetPrefix: rows.length,
    totalHeight: rows.length * 100, currentRows: rows, scrollTop: null, scrollTarget: null,
    wheelAt: 0, pinned: false, listH: 400, selection: null, lastSelection: null, revealTried: null,
    press: null, opened: new Set(), results: new Map(),
    scroll: { offset: () => ({ x: 0, y: 0 }), viewport_size: () => ({ width: 600, height: 400 }) },
    loadResults: noop, hitBar: () => null, findMark: (text) => text, mentionsIn: (text) => text,
    ...extra,
  });
}

describe("text selection in the transcript", () => {
  test("a row's settled selection is remembered; null clears only its own", () => {
    const chat = chatFor();
    chat.noteSelection("a:0", { text: "hello", range: { start: 0, end: 5 } });
    expect(chat.selection).toEqual({ rowId: "a:0", text: "hello" });
    chat.noteSelection("a:0", null);
    expect(chat.selection).toBeNull();
    chat.noteSelection("a:0", { text: "hello" });
    chat.noteSelection("a:1", null);
    expect(chat.selection?.text).toBe("hello");
    chat.noteSelection("a:0", { text: "   " });
    expect(chat.selection).toBeNull();
  });

  test("a newer selection in another row replaces the old one", () => {
    const chat = chatFor();
    chat.noteSelection("a:0", { text: "first" });
    chat.noteSelection("a:1", { text: "second" });
    expect(chat.selection).toEqual({ rowId: "a:1", text: "second" });
  });

  test("code blocks render as selectable TextViews with selection handlers", () => {
    const chat = chatFor();
    const row = { kind: "code", id: "a:c0", lang: "js", code: "const x = 1;\nconst y = 2;" };
    const views = textViews(chat.rowBare(row, {}, "v1-"));
    expect(views.length).toBe(1);
    expect(views[0].meta.selectable).toBe(true);
    expect(views[0].meta.markdown).toContain("const x = 1;");
    expect(views[0].meta.markdown).toContain("const y = 2;");
    expect(typeof views[0].meta.onSelectionChange).toBe("function");
    views[0].meta.onSelectionChange({ text: "const y = 2;", range: { start: 31, end: 43 } }, {});
    expect(chat.selection).toEqual({ rowId: "a:c0", text: "const y = 2;" });
    views[0].meta.onSelectionChange(null, {});
    expect(chat.selection).toBeNull();
  });

  test("code fences keep an odd info string inside the fence", () => {
    const chat = chatFor();
    const views = textViews(chat.rowBare({ kind: "code", id: "a:c0", lang: "js`\nmore", code: "x" }, {}, "v1-"));
    expect(views[0].meta.markdown.startsWith("```jsmore\n")).toBe(true);
  });

  test("measuring copies stay selectable without registering handlers", () => {
    const chat = chatFor();
    const row = { kind: "code", id: "a:c0", code: "x" };
    const views = textViews(chat.rowBare(row, {}, "m-"));
    expect(views.length).toBe(1);
    expect(views[0].meta.selectable).toBe(true);
    expect(views[0].meta.onSelectionChange).toBeUndefined();
  });

  test("markdown messages also register selection handlers", () => {
    const chat = chatFor();
    const views = textViews(chat.rowBare({ kind: "agent", id: "a:0", text: "hello **world**" }, {}, "v1-"));
    expect(views.length).toBe(1);
    expect(typeof views[0].meta.onSelectionChange).toBe("function");
  });

  test("right-click copies the selected text, else the whole row", () => {
    const rows = [
      { kind: "code", id: "a:c0", code: "const x = 1;\nconst y = 2;" },
      { kind: "agent", id: "a:0", text: "whole message", bar: { id: "b:a", target: "whole message" } },
    ];
    const written = [];
    const cx = { write_to_clipboard: (text) => written.push(text), timer: { after: noop }, notify: noop };
    const chat = chatFor(rows, { selection: { rowId: "a:c0", text: "const y = 2;", range: null } });
    chat.copyRow("a:c0", rows, cx);
    expect(written).toEqual(["const y = 2;"]);
    chat.copyRow("a:0", rows, cx);
    expect(written[1]).toBe("whole message");
    const plain = chatFor(rows);
    plain.copyRow("a:c0", rows, cx);
    expect(written[2]).toBe("const x = 1;\nconst y = 2;");
  });

  test("a band icon runs its action on its own click, not the row's hit test", () => {
    const chat = chatFor();
    const bar = { id: "b:a", of: "a:0", target: "hello", text: "hello", side: "agent", at: 1, pills: [], acts: ["copy", "reply", "fork"] };
    const acted = [];
    const tree = chat.bar(bar, {}, 0, true, (what) => acted.push(what));
    const clicks = clickables(tree);
    const expected = chat.barLayout(bar).parts.filter((part) => part.hover && part.what !== "time").map((part) => part.what);
    expect(clicks.length).toBe(expected.length);
    let stopped = 0;
    for (const node of clicks) node.meta.onClick({}, { stop_propagation: () => { stopped += 1; }, notify: noop });
    expect(acted).toEqual(expected);
    expect(stopped).toBe(expected.length);
  });

  test("a right release swallowed by the view still copies the settled selection once", () => {
    const chat = chatFor();
    const written = [];
    const cx = { write_to_clipboard: (text) => written.push(text), timer: { after: noop }, notify: noop };
    chat.noteSelection("a:0", { text: "selected words" });
    chat.noteSelection("a:0", null);
    expect(chat.copySettledSelection(cx)).toBe(true);
    expect(written).toEqual(["selected words"]);
    chat.selection = null;
    chat.lastSelection = null;
    expect(chat.copySettledSelection(cx)).toBe(false);
  });

  test("a right-click still copies the selection if the view cleared it on press", () => {
    const rows = [{ kind: "agent", id: "a:0", text: "whole message" }];
    const written = [];
    const cx = { write_to_clipboard: (text) => written.push(text), timer: { after: noop }, notify: noop };
    const chat = chatFor(rows);
    chat.noteSelection("a:0", { text: "selected words" });
    chat.noteSelection("a:0", null);
    expect(chat.selection).toBeNull();
    chat.copyRow("a:0", rows, cx);
    expect(written).toEqual(["selected words"]);
    chat.lastSelection = null;
    chat.copyRow("a:0", rows, cx);
    expect(written[1]).toBe("whole message");
  });

  test("a settled selection marks the current press as a drag", () => {
    const chat = chatFor();
    chat.press = { x: 0, y: 0, dragged: false };
    chat.noteSelection("a:0", { text: "picked" });
    expect(chat.press.dragged).toBe(true);
    chat.press.dragged = false;
    chat.noteSelection("a:0", { text: "picked" });
    expect(chat.press.dragged).toBe(false);
  });

  test("a drag over text does not count as a row click", () => {
    const rows = [{ kind: "brief", id: "b1", text: "hello" }];
    const cx = { notify: noop };
    const chat = chatFor(rows, { opened: new Set(["b1"]) });
    chat.press = { x: 10, y: 10, dragged: true };
    chat.clickRow("b1", rows, cx, [100]);
    expect(chat.opened.has("b1")).toBe(true);
    chat.press = { x: 10, y: 10, dragged: false };
    chat.clickRow("b1", rows, cx, [100]);
    expect(chat.opened.has("b1")).toBe(false);
  });

  test("a slightly moved press still toggles a collapsed brief", () => {
    const rows = [{ kind: "brief", id: "b1", text: "hello" }];
    const cx = { notify: noop };
    const chat = chatFor(rows);
    chat.press = { x: 10, y: 10, dragged: true };
    chat.clickRow("b1", rows, cx, [100]);
    expect(chat.opened.has("b1")).toBe(true);
  });

  test("a slightly moved press still activates a control row", () => {
    const rows = [{ kind: "tools", id: "t1", steps: [{ id: "s", line: "Ran" }] }];
    const cx = { notify: noop };
    const chat = chatFor(rows);
    chat.press = { x: 10, y: 10, dragged: true };
    chat.clickRow("t1", rows, cx, [100]);
    expect(chat.opened.has("t1")).toBe(true);
  });
});

describe("the transcript's visible window", () => {
  const rows = Array.from({ length: 10 }, (_, index) => ({ id: `r${index}`, kind: "agent", text: "x" }));

  test("it draws the visible rows and a buffer around them", () => {
    const chat = chatFor(rows);
    let win = chat.transcriptWindow(rows, 300);
    expect(win).toMatchObject({ start: 0, end: 3, renderStart: 0, renderEnd: 10, top: 0, height: 1000, exact: false });
    expect(chat.range).toEqual({ start: 0, end: 3 });

    chat.scrollTop = null;
    chat.scroll = { offset: () => ({ x: 0, y: 500 }), viewport_size: () => ({ width: 600, height: 300 }) };
    win = chat.transcriptWindow(rows, 300);
    expect(win).toMatchObject({ start: 5, end: 8, exact: false });
    expect(chat.range).toEqual({ start: 5, end: 8 });
  });

  test("a pending reveal renders the exact viewport at the target offset", () => {
    const chat = chatFor(rows, { scrollTarget: { id: "r5", center: true } });
    let win = chat.transcriptWindow(rows, 300);
    expect(win).toMatchObject({ top: 400, height: 300, start: 4, end: 7, exact: true });
    expect(chat.scrollTop).toBe(400);

    chat.scroll = { offset: () => ({ x: 0, y: 400 }), viewport_size: () => ({ width: 600, height: 300 }) };
    win = chat.transcriptWindow(rows, 300);
    expect(chat.scrollTarget).toBeNull();
    expect(win.exact).toBe(false);
  });

  test("a reveal the scroll area refuses falls back to the buffered window", () => {
    const chat = chatFor(rows, { scrollTarget: { id: "r5", center: true } });
    let win = chat.transcriptWindow(rows, 300);
    expect(win.exact).toBe(true);
    // The native offset did not move: scroll_to_item() left it where it was.
    win = chat.transcriptWindow(rows, 300);
    expect(win.exact).toBe(false);
    expect(win).toMatchObject({ start: 0, end: 3, renderStart: 0, renderEnd: 10, top: 0, height: 1000 });
    expect(chat.scrollTarget).toBeNull();
  });

  test("a fresh request retries a refused reveal, while pinned following does not loop", () => {
    const chat = chatFor(rows, { scrollTarget: { id: "r5", center: true, fresh: true } });
    expect(chat.transcriptWindow(rows, 300).exact).toBe(true);
    expect(chat.transcriptWindow(rows, 300).exact).toBe(false);
    chat.scrollTarget = { id: "r5", center: true, fresh: true };
    expect(chat.transcriptWindow(rows, 300).exact).toBe(true);
    expect(chat.transcriptWindow(rows, 300).exact).toBe(false);

    const pinned = chatFor(rows, { pinned: true, stick: true });
    pinned.follow_bottom(rows);
    expect(pinned.transcriptWindow(rows, 300).exact).toBe(true);
    expect(pinned.transcriptWindow(rows, 300).exact).toBe(false);
    expect(pinned.transcriptWindow(rows, 300).exact).toBe(false);
  });

  test("prepared row offsets start at zero so the bottom window reaches the newest row", () => {
    const chat = chatFor(rows, {
      rowOffsets: [], offsetPrefix: 0, totalHeight: 0, sizes: [],
      heights: new Map(), estimates: null, heightsFor: 75, measureContent: new Map(),
      scrollTarget: null, revealTried: null, pinned: true,
    });
    chat.prepareSizes(rows, rows.map((row) => row.id));
    expect(chat.rowOffsets[0]).toBe(0);
    expect(chat.offsetAt(rows.length)).toBe(chat.totalHeight);
    chat.listH = 400;
    const win = chat.transcriptWindow(rows, 400);
    expect(win.exact).toBe(true);
    expect(win.start).toBeGreaterThan(0);
    expect(win.renderEnd).toBe(rows.length);
    expect(win.renderEnd).toBeGreaterThan(win.renderStart);
  });

  test("following the newest or an anchor targets the row, not a stale index", () => {
    const chat = chatFor(rows, { pinned: true, stick: true });
    chat.follow_bottom(rows);
    expect(chat.scrollTarget).toEqual({ bottom: true, fresh: true });
    let win = chat.transcriptWindow(rows, 300);
    expect(win).toMatchObject({ top: 700, height: 300, start: 7, end: 10, exact: true });

    const anchored = chatFor(rows, { reanchor: true, anchor: { id: "r3", until: Date.now() + 1000 } });
    anchored.follow_bottom(rows);
    expect(anchored.scrollTarget).toEqual({ id: "r3", fresh: true });
    win = anchored.transcriptWindow(rows, 300);
    expect(win).toMatchObject({ top: 300, height: 300, start: 3, end: 6, exact: true });
  });
});
