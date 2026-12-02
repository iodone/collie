import { beforeEach, describe, expect, mock, test } from "bun:test";

const state = { slots: {}, stores: {}, hcCalls: [], execResult: null };
const noop = () => {};

mock.module("herdr", () => ({
  focused: () => null,
  props: () => ({}),
  run: noop,
  theme: () => ({}),
  home: () => "/home",
  hc: async (args) => { state.hcCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
  exec: async () => state.execResult ?? { code: 0, stdout: "", stderr: "" },
  shared: (key) => key === "coordinator.slots" ? state.slots : state.stores[key],
  setShared: (key, value) => { state.stores[key] = value; },
  watchFolder: async () => {},
  window: () => null,
  settings: () => ({}),
  playSound: noop,
  notify: noop,
  appHome: () => "/app",
  readTextFile: async () => null,
  writeTextFile: async () => {},
  nextCommand: async () => null,
  openOverlay: noop,
  knownAgents: () => [],
  machines: () => [],
  agents: () => [],
  panes: () => [],
  terminals: () => [],
  spaces: () => [],
}));
mock.module("gpui-kit", () => ({ View: class {}, div: noop, svg: noop, image: noop }));
mock.module("gpui-base", () => ({
  v_flex: noop,
  h_flex: noop,
  TextareaState: class {},
  Textarea: noop,
  Scrollbar: noop,
  VirtualListScrollHandle: class {},
  TextView: noop,
  v_virtual_list: noop,
  InputState: class {},
  Input: noop,
}));

// Runtime imports need the Herdr and GPUI boundaries mocked first.
const { default: Chat } = await import("../main.js");
const { decisionChoices, decisionReply } = await import("../core/decision-card.js");
const { decisionStrips } = await import("../cards.js");

const decision = {
  id: "dc_1",
  state: "waiting",
  space: "sp1",
  receipt_ref: "rc_1",
  run: { task_ref: "COLL-1" },
  card: {
    state: "open",
    question: "Continue?",
    options: ["accept", "rework"],
    choices: [{ option: "accept", label: "Continue with the result" }],
    created_at: "2026-01-01T00:00:00Z",
  },
};

function bareChat(overrides = {}) {
  const chat = Object.create(Chat.prototype);
  return Object.assign(chat, {
    addr: "t1",
    machine: null,
    kind: "claude",
    phase: "ready",
    asks: [],
    pending: [],
    queue: [],
    replied: [],
    cards: { replyWith: noop },
    taskTags: () => "",
    saveSoon: noop,
    decisionId: decision.id,
    decisionShownAt: 1,
  }, overrides);
}

const cx = () => ({ notify: noop, spawn: noop });

beforeEach(() => {
  state.slots = {};
  state.stores = {};
  state.hcCalls = [];
  state.execResult = null;
});

describe("Decision chat replies", () => {
  test("a choice is a Coordinator message, never an unrelated CLI ask answer", () => {
    const ask = { id: "ask-1" };
    const replyWith = mock(noop);
    const chat = bareChat({ asks: [ask], cards: { replyWith } });

    chat.replyToDecision(decision, decision.card.choices[0], cx());

    expect(replyWith).not.toHaveBeenCalled();
    expect(chat.asks).toEqual([ask]);
    expect(chat.pending).toHaveLength(1);
    expect(chat.pending[0].msg.text).toBe(decisionReply(decision, decision.card.choices[0]));
    expect(chat.decisionId).toBeNull();
    expect(chat.decisionShownAt).toBeNull();
  });

  test("a queued blocked choice never presses Esc and restores its Decision", async () => {
    state.stores["collie-chat.screens"] = { t1: [{ state: "open" }] };
    state.execResult = { code: 0, stderr: "", stdout: JSON.stringify({
      jsonrpc: "2.0", id: 1,
      error: { message: "A dialog is open", data: { kind: "blocked" } },
    }) };
    const jobs = [];
    const context = { notify: noop, sleep: async () => {}, spawn: (fn) => { jobs.push(fn(context)); } };
    const chat = bareChat({ kind: "codex", status: () => "idle" });

    chat.replyToDecision(decision, decision.card.choices[0], context);
    expect(chat.queue).toHaveLength(1);
    expect(chat.decisionId).toBeNull();

    state.stores["collie-chat.screens"] = {};
    chat.drainQueue(context);
    await Promise.all(jobs);

    expect(state.hcCalls.filter((args) => args[0] === "keys" && args[2] === "esc")).toEqual([]);
    expect(chat.pending[0].failed).toBe("A dialog is open");
    expect(chat.decisionId).toBe(decision.id);
    expect(chat.decisionShownAt).toBe(1);
  });

  test("a choice stays open when Coordinator delivery is not accepted", () => {
    const replyWith = mock(noop);
    const chat = bareChat({ phase: "fresh", startAgent: () => false, asks: [{}], cards: { replyWith } });

    chat.replyToDecision(decision, decision.card.choices[0], cx());

    expect(replyWith).not.toHaveBeenCalled();
    expect(chat.decisionId).toBe(decision.id);
    expect(chat.decisionShownAt).toBe(1);
  });

  test("Other replaces a whitespace-only draft with references and selects the end", () => {
    let draft = " \n ";
    const box = {
      value: () => draft,
      set_value: mock((value) => { draft = value; }),
      set_selected_range: mock(noop),
      focus: mock(noop),
    };
    const chat = bareChat({ box });
    const expected = decisionReply(decision);

    chat.replyToDecision(decision, null, cx());

    expect(box.set_value).toHaveBeenCalledWith(expected);
    expect(box.set_selected_range).toHaveBeenCalledWith({ start: expected.length, end: expected.length });
    expect(box.focus).toHaveBeenCalled();
  });
});

describe("Decision cards in Coordinator slots", () => {
  test("an agentless slot uses its recorded space and reveals the requested Decision", () => {
    state.slots = { main: { space: "sp1", pane: "p1", tab: "tab1" } };
    const chat = bareChat({
      addr: null,
      role: "coordinator",
      slot: "main",
      thread: false,
      t: null,
      spaceDecisions: [decision],
      asks: [],
      sasks: [],
      wasks: [],
      codexCard: () => null,
      workerTasks: () => new Map(),
    });

    expect(chat.assistant()).toBe("sp1");
    const cards = chat.timelineCards();
    expect(cards).toHaveLength(1);
    expect(cards[0].id).toBe("decision:dc_1");
    expect(cards[0].strips.map((strip) => strip.label).filter(Boolean)).toEqual(["Continue with the result", "Other…"]);
  });

  test("options-only legacy cards expose no machine-command suggestions", () => {
    const card = { state: "open", question: "Legacy", options: ["accept", "rework", "archive", "drop", "later"] };
    expect(decisionChoices(card)).toEqual([]);
    const strips = decisionStrips({ ...decision, card }, noop);
    expect(strips.map((strip) => strip.label).filter(Boolean)).toEqual(["Other…"]);
  });
});
