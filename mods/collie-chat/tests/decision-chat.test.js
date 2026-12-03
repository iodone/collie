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
const { hit } = await import("../strips.js");
const { chatRequest, compatibleChatRequest } = await import("../core/chat-request.js");
const { decisionReference } = await import("../core/decision-reply.js");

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
    role: "coordinator",
    slot: "main",
    thread: false,
    myPane: () => "p1",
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

    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id };
    chat.replyToDecision(decision, decision.card.choices[0], cx());

    expect(replyWith).not.toHaveBeenCalled();
    expect(chat.asks).toEqual([ask]);
    expect(chat.pending).toHaveLength(1);
    expect(chat.pending[0].msg.text).toBe(decisionReply(decision, decision.card.choices[0]));
    expect(state.stores["collie-chat.openDecision"]).toEqual({ pane: "p1", decision: decision.id });
  });

  test("a queued blocked choice never presses Esc and leaves its Decision open", async () => {
    state.stores["collie-chat.screens"] = { t1: [{ state: "open" }] };
    state.execResult = { code: 0, stderr: "", stdout: JSON.stringify({
      jsonrpc: "2.0", id: 1,
      error: { message: "A dialog is open", data: { kind: "blocked" } },
    }) };
    const jobs = [];
    const context = { notify: noop, sleep: async () => {}, spawn: (fn) => { jobs.push(fn(context)); } };
    const chat = bareChat({ kind: "codex", status: () => "idle" });
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id };

    chat.replyToDecision(decision, decision.card.choices[0], context);
    expect(chat.queue).toHaveLength(1);
    expect(state.stores["collie-chat.openDecision"]).toEqual({ pane: "p1", decision: decision.id });

    state.stores["collie-chat.screens"] = {};
    chat.drainQueue(context);
    await Promise.all(jobs);

    expect(state.hcCalls.filter((args) => args[0] === "keys" && args[2] === "esc")).toEqual([]);
    expect(chat.pending[0].failed).toBe("A dialog is open");
    expect(state.stores["collie-chat.openDecision"]).toEqual({ pane: "p1", decision: decision.id });
  });

  test("a choice closes its shared selection only after successful delivery", () => {
    let complete;
    const chat = bareChat({ deliver: (msg) => { complete = () => chat.closeDecision(msg); return true; } });
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id };
    chat.replyToDecision(decision, decision.card.choices[0], cx());
    expect(state.stores["collie-chat.openDecision"]).not.toBeNull();
    complete();
    expect(state.stores["collie-chat.openDecision"]).toBeNull();
  });

  test("a deferred Coordinator reply closes only after its actual send succeeds", async () => {
    const msg = { coordinator: true, decision: decision.id };
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id };
    const chat = bareChat({
      firstSend: { text: "reply", msg },
      ownTerminal: () => ({ status: { state: "idle" }, turn: 0 }),
      path: "/tmp/chat.jsonl", start: 0,
      locate: async () => {}, pull: async () => {}, lookJobs: async () => {}, flag: async () => {},
      alerts: noop, drainQueue: noop,
    });
    const job = chat.follow({
      notify: noop, spawn: noop,
      sleep: async () => { throw new Error("stop after deferred send"); },
    });
    await expect(job).rejects.toThrow("stop after deferred send");
    expect(chat.firstSend).toBeNull();
    expect(state.stores["collie-chat.openDecision"]).toBeNull();
  });

  test("a choice stays open when Coordinator delivery is not accepted", () => {
    const replyWith = mock(noop);
    const chat = bareChat({ phase: "fresh", startAgent: () => false, asks: [{}], cards: { replyWith } });
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id, at: 100 };

    chat.replyToDecision(decision, decision.card.choices[0], cx());

    expect(replyWith).not.toHaveBeenCalled();
    expect(state.stores["collie-chat.openDecision"]).toEqual({ pane: "p1", decision: decision.id, at: 100 });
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
  test("an unrelated message does not dismiss an open waiting Decision", () => {
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id };
    let draft = "unrelated";
    const delivered = [];
    const chat = bareChat({
      box: { value: () => draft, set_value: (value) => { draft = value; } },
      picked: [], pickedTasks: [], files: [], quote: null,
      deliver: (msg) => { delivered.push(msg); return true; },
    });

    chat.send({ ...cx(), timer: { after: noop } });

    expect(delivered).toHaveLength(1);
    expect(state.stores["collie-chat.openDecision"]).toEqual({ pane: "p1", decision: decision.id });
  });

  test("an agentless slot uses its recorded space and reveals the requested Decision", () => {
    state.slots = { main: { space: "sp1", pane: "p1", tab: "tab1" } };
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id, at: 100 };
    const chat = bareChat({
      addr: null,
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
    expect(cards[0].at).toBe(100);
    expect(cards[0].id).toBe("decision:dc_1");
    expect(cards[0].strips.map((strip) => strip.label).filter(Boolean)).toEqual(["Continue with the result", "Other…"]);
  });

  test("a rebuilt view reveals the same waiting Decision from shared state", () => {
    state.slots = { main: { space: "sp1", pane: "p1", tab: "tab1" } };
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id };
    const chat = bareChat({ addr: null, spaceDecisions: [decision], asks: [], sasks: [], wasks: [], codexCard: () => null, workerTasks: () => new Map() });
    expect(chat.timelineCards().some((card) => card.id === `decision:${decision.id}`)).toBe(true);
  });

  test("a settled or closed Decision stays hidden despite its shared selection", () => {
    state.slots = { main: { space: "sp1", pane: "p1", tab: "tab1" } };
    state.stores["collie-chat.openDecision"] = { pane: "p1", decision: decision.id };
    const chat = bareChat({ addr: null, spaceDecisions: [{ ...decision, state: "settled" }], asks: [], sasks: [], wasks: [], codexCard: () => null, workerTasks: () => new Map() });
    expect(chat.timelineCards().some((card) => card.id === `decision:${decision.id}`)).toBe(false);
  });

  test("options-only legacy cards expose no machine-command suggestions", () => {
    const card = { state: "open", question: "Legacy", options: ["accept", "rework", "archive", "drop", "later"] };
    expect(decisionChoices(card)).toEqual([]);
    const strips = decisionStrips({ ...decision, card }, noop);
    expect(strips.map((strip) => strip.label).filter(Boolean)).toEqual(["Other…"]);
  });
});

describe("Card strip hit testing", () => {
  test("option and review rows hit without an x coordinate", () => {
    for (const kind of ["option", "review"]) {
      const strip = { kind, fn: noop };
      expect(hit(strip, undefined, { left: 0, right: 100 }, new Map())).toBe(strip);
    }
  });

  test("controls still use their measured x coordinates", () => {
    const left = { id: "left", label: "Left", fn: noop };
    const right = { id: "right", label: "Right", fn: noop };
    const strip = { kind: "controls", ctls: [left, right] };
    const widths = new Map([["left", 40], ["right", 40]]);
    expect(hit(strip, undefined, { left: 0, right: 100 }, widths)).toBeNull();
    expect(hit(strip, 10, { left: 0, right: 100 }, widths)).toBe(left);
    expect(hit(strip, 60, { left: 0, right: 100 }, widths)).toBe(right);
  });
});

describe("Inbox chat requests", () => {
  test("decision and prefill requests have mutually exclusive payloads", () => {
    expect(chatRequest({ pane: "p1", at: 100, kind: "decision", decision: "dc_1" }, "p1", null, 1000)).toEqual({ at: 100, action: { kind: "decision", decision: "dc_1" } });
    expect(chatRequest({ pane: "p1", at: 100, kind: "prefill", text: " Continue " }, "p1", null, 1000)).toEqual({ at: 100, action: { kind: "prefill", text: "Continue" } });
    expect(chatRequest({ pane: "p1", at: 100, kind: "decision", decision: "dc_1", text: "bad" }, "p1", null, 1000)).toEqual({ at: 100, action: null });
    expect(chatRequest({ pane: "p1", at: 100, kind: "prefill", text: "bad", decision: "dc_1" }, "p1", null, 1000)).toEqual({ at: 100, action: null });
  });

  test("requests expire and an acknowledged timestamp is not consumed again", () => {
    const request = { pane: "p1", at: 100, kind: "prefill", text: "Continue" };
    expect(chatRequest(request, "p1", null, 10100)).toBeNull();
    expect(chatRequest(request, "p1", 100, 1000)).toBeNull();
    expect(chatRequest(request, "p2", null, 1000)).toBeNull();
  });

  test("installed-version compatibility uses the same parser and acknowledgment", () => {
    const decision = { pane: "p1", at: 200, decision: "dc_1" };
    const prefill = { pane: "p1", at: 100, text: "Continue" };
    expect(compatibleChatRequest(null, decision, prefill, "p1", null, 1000)).toEqual({ at: 200, action: { kind: "decision", decision: "dc_1" } });
    expect(compatibleChatRequest({ pane: "p1", at: 300, kind: "prefill", text: "New" }, decision, prefill, "p1", null, 1000)).toEqual({ at: 300, action: { kind: "prefill", text: "New" } });
    expect(compatibleChatRequest({ pane: "other", at: 999999, kind: "prefill", text: "Other" }, decision, prefill, "p1", null, 1000)).toEqual({ at: 200, action: { kind: "decision", decision: "dc_1" } });
    expect(compatibleChatRequest({ pane: "p1", at: 100, kind: "prefill", text: "Stale" }, decision, null, "p1", null, 1000)).toEqual({ at: 200, action: { kind: "decision", decision: "dc_1" } });
    expect(compatibleChatRequest(null, decision, prefill, "p1", 200, 1000)).toBeNull();
    expect(compatibleChatRequest(null, null, prefill, "p1", null, 10100)).toBeNull();
  });
});

test("a Decision reference has Task, Decision, Receipt and an optional Turn", () => {
  expect(decisionReference(decision, "COLL-1", { turn: "turn-1" })).toBe("Task：@COLL-1\nDecision：dc_1\nReceipt：rc_1\nTurn：turn-1");
});
