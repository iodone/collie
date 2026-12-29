// The queue's poll asks the service for the projection since its last hash: an unchanged answer
// leaves the rows alone, and an earlier error clears on the next unchanged poll.
import { describe, expect, mock, test } from "bun:test";

const noop = () => {};
const sharedStore = new Map();
const calls = [];
let answer = () => ({ code: 0, stdout: "{}", stderr: "" });
mock.module("herdr", () => ({
  focused: () => ({ space: "sp" }), props: () => ({}), run: noop, theme: () => ({}), home: () => "/home",
  hc: async () => ({ stdout: "{}" }), exec: async (bin, argv) => { calls.push([bin, ...argv]); return answer(argv); },
  shared: (key) => sharedStore.get(key) ?? null, setShared: (key, value) => sharedStore.set(key, value),
  watchFolder: async () => ({ next: new Promise(noop) }), window: () => null, settings: () => ({}),
  playSound: noop, notify: noop, appHome: () => "/app", readTextFile: async () => null, writeTextFile: async () => {},
  nextCommand: async () => null, openOverlay: noop, knownAgents: () => [], machines: () => [],
  agents: () => [], panes: () => [], terminals: () => [], spaces: () => [{ id: "sp", active: true, tabs: [] }],
  closeOverlay: noop, layout: () => ({}), checking: () => false,
}));
mock.module("gpui-kit", () => ({ View: class {}, div: noop, svg: noop, image: noop }));
mock.module("gpui-base", () => ({ v_flex: noop, h_flex: noop, TextareaState: class {}, Textarea: noop, Scrollbar: noop, ScrollHandle: class {}, VirtualListScrollHandle: class {}, TextView: { markdown: noop }, v_virtual_list: noop, InputState: class {}, Input: noop }));

const { default: Inbox } = await import("../inbox.js");
mock.restore();

const snapshot = {
  tasks: [{ ref: "COLL-1", title: "Task", space: "sp", state: "todo", created_at: "2026-12-24T09:00:00Z" }],
};
const hash = "h1";

function queue() {
  const inbox = Object.create(Inbox.prototype);
  Object.assign(inbox, {
    view: "queue", filter: "all", spaceFilter: "current", works: [], staged: [], rows: [],
    groups: { needs: [], todo: [], working: [], settled: [] }, targets: new Map(), receipts: new Map(),
    error: null, loading: false, dirty: false, inboxHash: "", renderSig: null, clockSig: null,
  });
  return inbox;
}

async function refresh(inbox) {
  let pending = null;
  const cx = { spawn: (fn) => { pending = fn(cx); }, notify: noop };
  inbox.refresh(cx);
  await pending;
}

describe("the Inbox queue polls with its last hash", () => {
  test("an unchanged answer keeps the rows, and clears an earlier error", async () => {
    calls.length = 0;
    sharedStore.clear();
    const inbox = queue();
    answer = () => ({ code: 0, stdout: JSON.stringify({ hash, data: snapshot }), stderr: "" });
    await refresh(inbox);
    expect(calls.at(-1)).toEqual(["/app/bin/collie", "inbox", "list", "--if-changed", ""]);
    expect(inbox.inboxHash).toBe(hash);
    expect(inbox.staged).toHaveLength(1);
    const shown = inbox.staged;

    answer = () => ({ code: 0, stdout: JSON.stringify({ unchanged: true, hash }), stderr: "" });
    await refresh(inbox);
    expect(calls.at(-1)).toEqual(["/app/bin/collie", "inbox", "list", "--if-changed", hash]);
    expect(inbox.staged).toBe(shown);
    expect(inbox.inboxHash).toBe(hash);

    // An error clears the rows; the next unchanged poll brings back the projection it already holds.
    inbox.error = "out of memory";
    inbox.rows = [];
    inbox.staged = [];
    await refresh(inbox);
    expect(inbox.error).toBeNull();
    expect(inbox.staged).toHaveLength(1);
  });
});
