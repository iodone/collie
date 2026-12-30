import { describe, expect, mock, test } from "bun:test";

// The shared mod log module: guard() turns a thrown error into a crash record, through the
// installed `collie log write` when the service is up and logs/incoming/ when it is down.
const state = { execs: [], mode: "up" };

mock.module("herdr", () => ({
  appHome: () => "/app",
  home: () => "/home/tester",
  checking: () => false,
  exec: async (command, args = []) => {
    state.execs.push([command, ...args]);
    return state.mode === "up" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "service down" };
  },
  props: () => ({}), closeOverlay: () => {}, run: () => {}, theme: () => ({}),
  settings: () => ({}), notify: () => {}, spaces: () => [],
}));
class FakeElement {
  on_click(handler) { this.handler = handler; return this; }
  when(condition, branch) { if (condition) branch(this); return this; }
  child() { return this; }
}
mock.module("gpui-kit", () => ({ View: class {}, div: () => new FakeElement(), svg: () => new FakeElement() }));
function fakeInputState() {
  const handlers = {};
  return {
    on(event, handler) { handlers[event] = handler; return true; },
    fire(event, ...args) { return handlers[event]?.(...args); },
  };
}
mock.module("gpui-base", () => ({
  v_flex: () => ({}),
  InputState: { new: () => fakeInputState() },
  TextareaState: { new: () => fakeInputState() },
}));

const { guard, guardView, modLog, logEvent, logError } = await import("../lib/log.js");
const otherMod = await import("../../collie-chat/lib/log.js");
const { TextareaState } = await import("gpui-base");
mock.restore();

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const submitted = (exec) => JSON.parse(exec[4]);

describe("the shared mod log guard", () => {
  test("a guarded sync throw becomes one crash record through the service", async () => {
    state.mode = "up";
    state.execs = [];
    const guarded = guard(() => { throw new TypeError("bad option 123 at /tmp/x/y.js"); }, {
      mod: "collie-demo", event: "render", space: "sp1", task_ref: "COLL-6",
    });
    expect(guarded()).toBeUndefined();
    await settle();
    expect(state.execs).toHaveLength(1);
    expect(state.execs[0].slice(0, 4)).toEqual(["/app/bin/collie", "log", "write", "--json"]);
    const record = submitted(state.execs[0]);
    expect(record).toMatchObject({
      source: "crash", component: "mod:collie-demo", event: "render", level: "error",
      error_class: "TypeError", space: "sp1", task_ref: "COLL-6", surface: "window",
    });
    expect(record.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(record.stack).not.toContain("/tmp/x");
    expect(record.pid).toBe(process.pid);
    expect(record.os).toBe(process.platform);
  });

  test("when the service is down the record is spooled as one file in logs/incoming", async () => {
    state.mode = "down";
    state.execs = [];
    guard(() => { throw new Error("offline 55"); }, { mod: "collie-demo", event: "tick" })();
    await settle();
    expect(state.execs).toHaveLength(2);
    expect(state.execs[0].slice(0, 2)).toEqual(["/app/bin/collie", "log"]);
    const spool = state.execs[1];
    expect(spool.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(spool[4]).toBe("/home/tester/.local/state/collie/logs/incoming");
    expect(JSON.parse(spool[5])).toEqual(submitted(state.execs[0]));
    expect(spool[6]).toMatch(/\.json$/);
    expect(spool[7]).toBe("500");
    expect(spool[2]).toContain(".tmp-$3.part");
    expect(spool[2]).not.toMatch(/\.tmp-\$3["']/);
    expect(spool[5]).not.toContain("\n");
    expect(JSON.parse(spool[5])).toMatchObject({ source: "crash", error_class: "Error", event: "tick" });

    const previous = process.env.COLLIE_STATE_DIR;
    process.env.COLLIE_STATE_DIR = "/tmp/custom-collie-state";
    state.execs = [];
    guard(() => { throw new Error("custom state 56"); }, { mod: "collie-demo", event: "tick" })();
    await settle();
    expect(state.execs[1][4]).toBe("/tmp/custom-collie-state/logs/incoming");
    if (previous === undefined) delete process.env.COLLIE_STATE_DIR;
    else process.env.COLLIE_STATE_DIR = previous;
    state.mode = "up";
  });

  test("async rejections are caught, and rethrow keeps the caller's throw", async () => {
    state.mode = "up";
    state.execs = [];
    const asyncGuarded = guard(async () => { throw new RangeError("async boom 9"); }, "collie-demo");
    expect(await asyncGuarded()).toBeUndefined();
    await settle();
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "RangeError", event: "mod.guard" });

    state.execs = [];
    const strict = guard(() => { throw new Error("strict boom"); }, { mod: "collie-demo", event: "strict" }, { rethrow: true });
    expect(() => strict()).toThrow("strict boom");
    await settle();
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "Error", event: "strict" });
  });

  test("logEvent and logError use the mod sink with level and normalized error", async () => {
    state.execs = [];
    await logEvent("warn", "cache.miss", { mod: "collie-demo", space: "sp2", msg: "stale" });
    await logError("render.fail", { mod: "collie-demo" }, new TypeError("bad render"));
    expect(state.execs).toHaveLength(2);
    expect(submitted(state.execs[0])).toMatchObject({
      source: "mod:collie-demo", event: "cache.miss", level: "warn", space: "sp2", msg: "stale",
    });
    expect(submitted(state.execs[1])).toMatchObject({
      source: "mod:collie-demo", event: "render.fail", level: "error", error_class: "TypeError",
    });
    expect(submitted(state.execs[1]).msg).toContain("bad render");
  });

  test("modLog writes a plain mod record with the shared keys", async () => {
    state.execs = [];
    await modLog("collie-demo", "files.open", { level: "info", space: "sp2", msg: "\u001b[32mopened\u001b[0m" });
    expect(state.execs).toHaveLength(1);
    const record = submitted(state.execs[0]);
    expect(record).toMatchObject({
      source: "mod:collie-demo", component: "mod:collie-demo", event: "files.open", level: "info",
      space: "sp2", msg: "opened", surface: "window",
    });
    expect(record.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  test("guardView reports lifecycle errors, inline render handlers and cx callbacks", async () => {
    state.execs = [];
    class Demo extends Object {
      init() { this.ready = true; }
      render() {
        const element = new FakeElement();
        element.on_click(() => { throw new Error("click boom 5"); });
        state.element = element;
        return element;
      }
      spawnThrough(cx) { return cx.spawn(async () => { throw new Error("spawn boom 4"); }); }
    }
    const Guarded = guardView(Demo, "collie-demo");
    const view = new Guarded();
    view.init();
    expect(view.ready).toBe(true);

    const guardedOnClick = FakeElement.prototype.on_click;
    view.render();
    expect(FakeElement.prototype.on_click).toBe(guardedOnClick);
    expect(() => state.element.handler({}, {})).not.toThrow();
    await settle();
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "Error", event: "render.on_click" });

    state.execs = [];
    const cx = { spawn(body) { return body({}); }, notify() {} };
    await view.spawnThrough(cx);
    await settle();
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "Error", event: "spawnThrough.spawn" });
  });

  test("an error the mod catches internally is not a crash, while an escaping one is reported once", async () => {
    state.execs = [];
    class Handled extends Object {
      render() {
        try { this.fail(); } catch { /* the card shows it */ }
        return new FakeElement();
      }
      fail() { throw new Error("handled local failure"); }
    }
    const HandledView = guardView(Handled, "collie-demo");
    const handled = new HandledView();
    expect(handled.render()).toBeInstanceOf(FakeElement);
    expect(() => handled.fail()).toThrow("handled local failure");
    await settle();
    expect(state.execs).toHaveLength(0);

    class Nested extends Object {
      render() { return this.boom(); }
      boom() { throw new Error("nested boom 6"); }
      spawnVia(cx) {
        return cx.spawn(async () => {
          this.boom();
        });
      }
    }
    const Guarded = guardView(Nested, "collie-demo");
    const view = new Guarded();
    expect(() => view.render()).toThrow("nested boom 6");
    await settle();
    expect(state.execs).toHaveLength(1);
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "Error", event: "render" });

    state.execs = [];
    const cx = { spawn(body) { return body({}); }, notify() {} };
    await view.spawnVia(cx).catch(() => {});
    await settle();
    expect(state.execs).toHaveLength(1);
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "Error", event: "spawnVia.spawn" });
  });

  test("callbacks registered inside cx.spawn, after await and after render are guarded", async () => {
    state.execs = [];
    class Late extends Object {
      init() { this.ready = true; }
      render() { return new FakeElement(); }
      start(cx) {
        return cx.spawn(async () => {
          const immediate = new FakeElement();
          immediate.on_click(() => { throw new Error("spawn registration 1"); });
          state.immediateElement = immediate;
          await Promise.resolve();
          const later = new FakeElement();
          later.on_click(() => { throw new Error("post-await registration 2"); });
          state.laterElement = later;
        });
      }
    }
    const Guarded = guardView(Late, "collie-demo");
    const view = new Guarded();
    view.render();
    const cx = { spawn(body) { return body({ notify() {} }); }, notify() {} };
    await view.start(cx);
    await settle();

    expect(() => state.immediateElement.handler({}, {})).not.toThrow();
    await settle();
    expect(() => state.laterElement.handler({}, {})).not.toThrow();
    await settle();
    const records = state.execs.map((exec) => submitted(exec));
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.error_class)).toEqual(["Error", "Error"]);
    expect(records[0].msg).toContain("spawn registration");
    expect(records[1].msg).toContain("post-await registration");

    state.execs = [];
    const afterRender = new FakeElement();
    afterRender.on_click(() => { throw new Error("registration after render 3"); });
    expect(() => afterRender.handler({}, {})).not.toThrow();
    await settle();
    expect(submitted(state.execs[0]).msg).toContain("registration after render");
  });

  test("a mod's async continuation keeps its context after another mod runs", async () => {
    state.mode = "up";
    state.execs = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const running = guard(async () => {
      markStarted();
      await gate;
      const element = new FakeElement();
      element.on_click(() => { throw new Error("late element boom"); });
      state.crossElement = element;
      const box = TextareaState.new({ placeholder: "" });
      box.on("submit", () => { throw new Error("late input boom"); });
      state.crossBox = box;
    }, { mod: "collie-a", event: "start" })();
    await started;
    otherMod.guard(() => "ok", { mod: "collie-b", event: "other" })();
    release();
    await running;
    await settle();

    expect(() => state.crossElement.handler({}, {})).not.toThrow();
    await settle();
    expect(() => state.crossBox.fire("submit")).not.toThrow();
    await settle();
    const records = state.execs.map((exec) => submitted(exec));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      source: "crash", component: "mod:collie-a", event: "start.on_click", error_class: "Error",
    });
    expect(records[1]).toMatchObject({
      source: "crash", component: "mod:collie-a", event: "start.on:submit", error_class: "Error",
    });
  });

  test("when two mods are pending, each async continuation keeps its own guard context", async () => {
    state.mode = "up";
    state.execs = [];
    const shared = globalThis[Symbol.for("collie.log.guardState")];
    const pendingBefore = shared.pending.length;
    let releaseA;
    let releaseB;
    const gateA = new Promise((resolve) => { releaseA = resolve; });
    const gateB = new Promise((resolve) => { releaseB = resolve; });
    let markA;
    let markB;
    const startedA = new Promise((resolve) => { markA = resolve; });
    const startedB = new Promise((resolve) => { markB = resolve; });
    const runningA = guard(async () => {
      markA();
      await gateA;
      const element = new FakeElement();
      element.on_click(() => { throw new Error("two pending element boom"); });
      state.twoPendingElement = element;
      const box = TextareaState.new({ placeholder: "" });
      box.on("submit", () => { throw new Error("two pending input boom"); });
      state.twoPendingBox = box;
    }, { mod: "collie-a", event: "startA" })();
    const runningB = otherMod.guard(async () => {
      markB();
      await gateB;
    }, { mod: "collie-b", event: "startB" })();
    await Promise.all([startedA, startedB]);
    if (shared.als) expect(shared.pending).toHaveLength(pendingBefore);
    releaseA();
    await runningA;
    await settle();

    expect(() => state.twoPendingElement.handler({}, {})).not.toThrow();
    await settle();
    expect(() => state.twoPendingBox.fire("submit")).not.toThrow();
    await settle();
    const records = state.execs.map((exec) => submitted(exec));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      source: "crash", component: "mod:collie-a", event: "startA.on_click", error_class: "Error",
    });
    expect(records[1]).toMatchObject({
      source: "crash", component: "mod:collie-a", event: "startA.on:submit", error_class: "Error",
    });

    releaseB();
    await runningB;
  });

  test("without async context, repeated pending guards share entries and mixed mods degrade to unknown", async () => {
    state.mode = "up";
    state.execs = [];
    const shared = globalThis[Symbol.for("collie.log.guardState")];
    const savedAls = shared.als;
    const savedFallback = shared.fallback;
    shared.als = null;
    try {
      let releaseA;
      let releaseB;
      let releaseOne;
      let releaseTwo;
      const gateA = new Promise((resolve) => { releaseA = resolve; });
      const gateB = new Promise((resolve) => { releaseB = resolve; });
      const gateOne = new Promise((resolve) => { releaseOne = resolve; });
      const gateTwo = new Promise((resolve) => { releaseTwo = resolve; });
      const waitA = () => gateA.then(() => undefined);
      const waitB = () => gateB.then(() => undefined);
      const waitOne = () => gateOne.then(() => undefined);
      const waitTwo = () => gateTwo.then(() => undefined);
      const firstA = guard(waitA, { mod: "collie-a", event: "loop" })();
      const secondA = guard(waitA, { mod: "collie-a", event: "loop" })();
      const otherB = otherMod.guard(waitB, { mod: "collie-b", event: "loop" })();
      expect(shared.pending).toHaveLength(2);

      const mixed = new FakeElement();
      mixed.on_click(() => { throw new Error("mixed pending boom"); });
      expect(() => mixed.handler({}, {})).not.toThrow();
      await settle();
      expect(submitted(state.execs[0])).toMatchObject({ component: "mod:unknown", event: "callback.on_click" });

      state.execs = [];
      releaseA();
      await Promise.all([firstA, secondA]);
      expect(shared.pending).toHaveLength(1);
      const onlyB = new FakeElement();
      onlyB.on_click(() => { throw new Error("only b pending boom"); });
      expect(() => onlyB.handler({}, {})).not.toThrow();
      await settle();
      expect(submitted(state.execs[0])).toMatchObject({ component: "mod:collie-b", event: "loop.on_click" });

      releaseB();
      await otherB;
      expect(shared.pending).toHaveLength(0);

      const one = guard(waitOne, { mod: "collie-a", event: "one", task_ref: "COLL-1" })();
      const two = guard(waitTwo, { mod: "collie-a", event: "two", task_ref: "COLL-2" })();
      expect(shared.pending).toHaveLength(2);
      state.execs = [];
      const sameMod = new FakeElement();
      sameMod.on_click(() => { throw new Error("same mod pending boom"); });
      expect(() => sameMod.handler({}, {})).not.toThrow();
      await settle();
      expect(submitted(state.execs[0])).toMatchObject({
        component: "mod:collie-a", event: "callback.on_click", task_ref: null,
      });
      releaseOne();
      releaseTwo();
      await Promise.all([one, two]);
      expect(shared.pending).toHaveLength(0);
    } finally {
      shared.als = savedAls;
      shared.fallback = savedFallback;
    }
  });

  test("function fields assigned after construction are guarded with their cx argument", async () => {
    state.execs = [];
    class LateField extends Object {
      init() {
        this.run = (cx) => cx.spawn(async () => { throw new Error("late field spawn 4"); });
      }
      render() { return new FakeElement(); }
    }
    const Guarded = guardView(LateField, "collie-demo");
    const view = new Guarded();
    view.init();
    const cx = { spawn(body) { return body({ notify() {} }); }, notify() {} };
    await view.run(cx).catch(() => {});
    await settle();
    expect(state.execs).toHaveLength(1);
    const record = submitted(state.execs[0]);
    expect(record).toMatchObject({ source: "crash", error_class: "Error", event: "run.spawn" });
    expect(record.msg).toContain("late field spawn");
  });

  test("lifecycle methods inherited from a base class are guarded", async () => {
    state.execs = [];
    class BaseView extends Object {
      update() { throw new Error("inherited update 8"); }
    }
    class ChildView extends BaseView {
      render() { return new FakeElement(); }
    }
    const Guarded = guardView(ChildView, "collie-demo");
    const view = new Guarded();
    expect(() => view.update()).toThrow("inherited update 8");
    await settle();
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "Error", event: "update" });
  });

  test("InputState and TextareaState .on handlers are guarded, including their cx", async () => {
    state.execs = [];
    class WithInput extends Object {
      init() {
        this.box = TextareaState.new({ placeholder: "" });
        this.box.on("change", (_event, cx) => {
          cx.spawn(async () => { throw new URIError("bad uri %"); });
        });
        this.box.on("submit", () => { throw new Error("submit boom 7"); });
      }
      render() { return new FakeElement(); }
    }
    const Guarded = guardView(WithInput, "collie-demo");
    const view = new Guarded();
    view.init();
    const cx = { spawn(body) { return body({}); }, notify() {} };
    expect(() => view.box.fire("change", {}, cx)).not.toThrow();
    await settle();
    expect(submitted(state.execs[0])).toMatchObject({ source: "crash", error_class: "URIError" });

    state.execs = [];
    expect(() => view.box.fire("submit", {}, cx)).not.toThrow();
    await settle();
    expect(submitted(state.execs[0])).toMatchObject({
      source: "crash", error_class: "Error", event: "init.on:submit", component: "mod:collie-demo",
    });
  });
});
