// Mod-side crash capture and the shared guard(). A mod cannot install a global error hook (the
// Herdr runtime has no window.onerror or process.on), so a mod's entry points, methods and cx
// callbacks run inside guard(fn, context). Records go through the installed `collie log write`
// (the service's /log/write route); when the service is down that CLI drops one file per record
// into logs/incoming/, which the service merges on its next tick. Copied into each mod by
// bin/collie-sync: edit lib/log.js, never a copy.

import * as herdr from "herdr";
import * as gpuiKit from "gpui-kit";
import * as gpuiBase from "gpui-base";
import { buildRecord, ID_KEYS, normalizeError } from "../core/log.js";

const appHome = () => {
  try { return typeof herdr.appHome === "function" ? String(herdr.appHome() || "") : ""; } catch { return ""; }
};
const homeDir = () => {
  try {
    if (typeof herdr.home === "function") {
      const value = herdr.home();
      if (value) return String(value);
    }
  } catch { /* fall back to HOME below */ }
  return typeof process !== "undefined" && process.env?.HOME ? String(process.env.HOME) : "";
};
const CLI = () => {
  const app = appHome().replace(/\/+$/, "");
  const base = app || `${homeDir().replace(/\/+$/, "")}/.config/herdr-app`;
  return `${base}/bin/collie`;
};
const INCOMING_MAX = 500;
const stateHome = () => {
  const env = typeof process !== "undefined" ? process.env : undefined;
  const chosen = env?.COLLIE_STATE_DIR || env?.HERDR_INBOX_STATE;
  const home = homeDir().replace(/\/+$/, "");
  if (chosen) {
    const value = String(chosen);
    const expanded = value === "~" ? home : value.startsWith("~/") ? `${home}${value.slice(1)}` : value;
    return expanded.replace(/\/+$/, "");
  }
  return `${home}/.local/state/collie`;
};
const INCOMING = () => `${stateHome()}/logs/incoming`;
const execFile = (...args) => {
  if (typeof herdr.exec !== "function") throw new Error("herdr exec is unavailable");
  return herdr.exec(...args);
};
const cxProxies = new WeakMap();
const cxContexts = new WeakMap();
const proxyTargets = new WeakMap();
const guardedProxies = new WeakSet();
const reportedErrors = new WeakSet();

// One guard state per JS realm: generated copies (one per mod) share the active context stack and
// install the element callback guard on the host prototype only once.
function makeAsyncStore() {
  try {
    const hooks = typeof process !== "undefined" && typeof process.getBuiltinModule === "function"
      ? process.getBuiltinModule("node:async_hooks")
      : null;
    if (hooks && typeof hooks.AsyncLocalStorage === "function") return new hooks.AsyncLocalStorage();
  } catch { /* fall back to the pending stack */ }
  return null;
}

const guardState = (() => {
  const key = Symbol.for("collie.log.guardState");
  const root = typeof globalThis !== "undefined" ? globalThis : {};
  let shared = root[key];
  if (!shared) {
    shared = { stack: [], pending: [], fallback: { mod: "unknown" }, proto: null, installed: false, als: makeAsyncStore() };
    try {
      Object.defineProperty(root, key, { value: shared, configurable: true, writable: true });
    } catch {
      try { root[key] = shared; } catch { /* a private global keeps a local state */ }
    }
  }
  if (!Array.isArray(shared.pending)) shared.pending = [];
  if (!(shared.pendingCounts instanceof Map)) shared.pendingCounts = new Map();
  if (!("als" in shared)) shared.als = makeAsyncStore();
  return shared;
})();

let dropped = 0;

function pendingKeyOf(ctx) {
  return `${ctx?.mod ?? "unknown"}\u0000${ctx?.event ?? ""}\u0000${ID_KEYS.map((key) => ctx?.[key] ?? "").join("\u0000")}`;
}

function currentGuardContext() {
  const top = guardState.stack[guardState.stack.length - 1];
  if (top) return top;
  const asyncContext = guardState.als ? guardState.als.getStore() : null;
  if (asyncContext) return asyncContext;
  if (guardState.pending.length) {
    const mods = new Set(guardState.pending.map((entry) => entry?.mod));
    if (mods.size !== 1) return { mod: "unknown" };
    if (guardState.pending.length > 1) return { mod: guardState.pending[0].mod };
    return guardState.pending[0];
  }
  return guardState.fallback;
}

/** True the first time this error is reported; later nested guards only rethrow it. */
function claimError(error) {
  if (!error || (typeof error !== "object" && typeof error !== "function")) return true;
  if (reportedErrors.has(error)) return false;
  reportedErrors.add(error);
  return true;
}

function isChecking() {
  try { return typeof herdr.checking === "function" && Boolean(herdr.checking()); } catch { return false; }
}

function runtimeInfo() {
  try {
    return {
      pid: typeof process !== "undefined" && Number.isInteger(process.pid) ? process.pid : null,
      os: typeof process !== "undefined" && process.platform ? process.platform : null,
    };
  } catch {
    return { pid: null, os: null };
  }
}

function contextOf(mod, context) {
  if (typeof context === "string") return { mod: context };
  return { mod, ...(context && typeof context === "object" ? context : {}) };
}

function idsOf(context) {
  const out = {};
  for (const key of ID_KEYS) if (context[key] !== undefined) out[key] = context[key];
  return out;
}

export function buildModRecord(mod, input = {}, context = {}) {
  const ctx = contextOf(mod, context);
  const info = runtimeInfo();
  return buildRecord({
    ...idsOf(ctx),
    ...info,
    surface: "window",
    ...input,
  }, {
    source: input.source ?? `mod:${mod}`,
    component: input.component ?? `mod:${mod}`,
    surface: "window",
    version: typeof process !== "undefined" && process.env?.COLLIE_VERSION ? process.env.COLLIE_VERSION : undefined,
    pid: info.pid,
    os: info.os,
    now: new Date(),
  });
}

/** Write one record: the service first (through collie), else one file in logs/incoming/. */
export async function deliver(record) {
  const payload = JSON.stringify(record);
  try {
    const result = await execFile(CLI(), ["log", "write", "--json", payload]);
    if (result && result.code === 0) return true;
  } catch { /* fall through to the spool */ }
  try {
    const dir = INCOMING();
    const name = `${Date.now()}-${Math.floor(Math.random() * 1e9).toString(36)}-${Math.random().toString(16).slice(2, 10)}.json`;
    // Write a temp file in the same folder and rename it, so the service's merge never sees a
    // half-written record.
    const script = 'mkdir -p "$1" && [ "$(ls -A "$1" 2>/dev/null | wc -l | tr -d " ")" -lt "$4" ] && printf "%s\\n" "$2" > "$1/.tmp-$3.part" && mv -f "$1/.tmp-$3.part" "$1/$3"';
    const result = await execFile("sh", ["-c", script, "x", dir, payload, name, String(INCOMING_MAX)]);
    if (result && result.code === 0) return true;
  } catch {
    /* count the drop below */
  }
  dropped += 1;
  return false;
}

export function droppedReports() {
  return dropped;
}

/** Record one ordinary event for a mod (level: debug/info/warn/error); low-frequency lifecycle events only. */
export function logEvent(level, event, fields = {}) {
  const mod = fields?.mod ?? currentGuardContext()?.mod ?? "unknown";
  return modLog(mod, event, { ...fields, level: fields.level ?? level });
}

export function logInfo(event, fields = {}) {
  return logEvent("info", event, fields);
}

export function logWarn(event, fields = {}) {
  return logEvent("warn", event, fields);
}

export function logError(event, fields = {}, error) {
  let details = fields;
  let thrown = error;
  if (thrown === undefined && (details instanceof Error || typeof details === "string")) {
    thrown = details;
    details = {};
  }
  const payload = { ...(details && typeof details === "object" ? details : {}) };
  if (thrown !== undefined) {
    const normalized = normalizeError(thrown);
    payload.error_class = payload.error_class ?? normalized.error_class;
    payload.stack = payload.stack ?? normalized.stack;
    if (payload.msg === undefined && normalized.message) payload.msg = normalized.message;
  }
  return logEvent("error", event, payload);
}

/** Record a crash record for one error, attributed to the mod in context. */
export function reportCrash(error, context = {}) {
  const mod = typeof context === "string" ? context : context?.mod ?? "unknown";
  const ctx = contextOf(mod, context);
  const normalized = normalizeError(error);
  const record = buildModRecord(mod, {
    source: "crash",
    component: `mod:${mod}`,
    event: ctx.event ?? "mod.guard",
    level: ctx.level ?? "error",
    error_class: normalized.error_class,
    stack: normalized.stack,
    msg: normalized.message || ctx.msg,
  }, ctx);
  return deliver(record);
}

/**
 * Wrap a function so a synchronous throw or a rejected promise becomes a crash record instead of
 * an unhandled error. Returns the function's value (or undefined after an error).
 * context: a mod name string, or { mod, event, space, task_ref, decision_ref, receipt_ref, turn_id, machine }.
 */
export function guard(fn, context = {}, options = {}) {
  if (typeof fn !== "function") return fn;
  const mod = typeof context === "string" ? context : context?.mod ?? "unknown";
  const ctx = contextOf(mod, context);
  const rethrow = Boolean(options && options.rethrow);
  // Internal helpers (methods a view calls itself) rethrow without reporting: only host entry
  // points report, so an error the mod catches and shows itself never becomes a crash record.
  const report = !(options && options.report === false);
  return function guarded(...args) {
    if (isChecking()) return fn.apply(this, args);
    if (ctx.mod !== "unknown") guardState.fallback = ctx;
    const wrappedArgs = args.map((arg) => (looksLikeCx(arg) ? guardCx(arg, ctx) : arg));
    // Internal helpers run many times per render (e.g. every row key); scanning all own fields
    // after each one exceeded Herdr's render budget. Host entry points (report: true) still settle.
    const settleFields = report ? () => { guardOwnFields(this, ctx); } : () => {};
    try {
      const result = withElementGuard(ctx, () => fn.apply(this, wrappedArgs));
      settleFields();
      if (result && typeof result.then === "function") {
        const trackPending = !guardState.als && ctx.mod !== "unknown";
        const pendingKey = trackPending ? pendingKeyOf(ctx) : null;
        if (trackPending) {
          const count = (guardState.pendingCounts.get(pendingKey) ?? 0) + 1;
          guardState.pendingCounts.set(pendingKey, count);
          const at = guardState.pending.findIndex((entry) => pendingKeyOf(entry) === pendingKey);
          if (at >= 0) guardState.pending[at] = ctx;
          else guardState.pending.push(ctx);
        }
        const release = () => {
          if (!trackPending) return;
          const count = (guardState.pendingCounts.get(pendingKey) ?? 1) - 1;
          if (count > 0) {
            guardState.pendingCounts.set(pendingKey, count);
          } else {
            guardState.pendingCounts.delete(pendingKey);
            const at = guardState.pending.findIndex((entry) => pendingKeyOf(entry) === pendingKey);
            if (at >= 0) guardState.pending.splice(at, 1);
          }
          if (guardState.fallback === ctx) {
            guardState.fallback = guardState.pending[guardState.pending.length - 1] ?? guardState.fallback;
          }
        };
        return result.then((value) => {
          release();
          settleFields();
          return value;
        }, (error) => {
          release();
          settleFields();
          if (report && claimError(error)) void reportCrash(error, ctx);
          if (rethrow) throw error;
          return undefined;
        });
      }
      return result;
    } catch (error) {
      settleFields();
      if (report && claimError(error)) void reportCrash(error, ctx);
      if (rethrow) throw error;
      return undefined;
    }
  };
}

function looksLikeCx(value) {
  return Boolean(value) && typeof value === "object" && typeof value.spawn === "function"
    && (typeof value.notify === "function" || Boolean(value.timer));
}

/** Guard a Herdr cx: every cx.spawn body and cx.timer callback runs inside guard(). */
export function guardCx(cx, context = {}) {
  if (!cx || (typeof cx !== "object" && typeof cx !== "function")) return cx;
  const mod = typeof context === "string" ? context : context?.mod ?? "unknown";
  const ctx = contextOf(mod, context);
  cxContexts.set(proxyTargets.get(cx) ?? cx, ctx);
  if (guardedProxies.has(cx)) return cx;
  if (cxProxies.has(cx)) return cxProxies.get(cx);
  const proxy = new Proxy(cx, {
    get(target, prop) {
      const active = cxContexts.get(target) ?? ctx;
      if (prop === "spawn") {
        const spawn = Reflect.get(target, prop, target);
        if (typeof spawn === "function") {
          const event = active.event ? `${active.event}.spawn` : "spawn";
          return (body, ...rest) => spawn.call(target, guard(body, { ...active, event }), ...rest);
        }
      }
      if (prop === "timer") {
        const timer = Reflect.get(target, prop, target);
        if (!timer || typeof timer !== "object") return timer;
        return new Proxy(timer, {
          get(t, p) {
            const fn = Reflect.get(t, p, t);
            if (["every", "after", "once", "interval"].includes(String(p)) && typeof fn === "function") {
              const current = cxContexts.get(target) ?? active;
              const event = current.event ? `${current.event}.${String(p)}` : `timer.${String(p)}`;
              return (ms, callback, ...rest) => fn.call(t, ms, guard(callback, { ...current, event }), ...rest);
            }
            return typeof fn === "function" ? fn.bind(t) : fn;
          },
        });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  proxyTargets.set(proxy, cx);
  cxProxies.set(cx, proxy);
  guardedProxies.add(proxy);
  return proxy;
}

const FIELD_GUARDED = Symbol.for("collie.log.fieldGuarded");
const viewInstances = new WeakSet();

/** Wrap every own function property (including ones a mod assigns after construction). */
function guardOwnFields(target, context) {
  if (!target || (typeof target !== "object" && typeof target !== "function")) return;
  if (!viewInstances.has(target)) return;
  for (const key of Object.getOwnPropertyNames(target)) {
    if (key === "constructor") continue;
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(target, key); } catch { continue; }
    if (!descriptor || typeof descriptor.value !== "function" || descriptor.value[FIELD_GUARDED]) continue;
    const wrapped = guard(descriptor.value, { ...context, event: key }, { rethrow: true, report: false });
    try { wrapped[FIELD_GUARDED] = true; } catch { /* ignore */ }
    try { Object.defineProperty(target, key, { ...descriptor, value: wrapped }); } catch { /* frozen instance */ }
  }
}

// Every gpui-kit element shares one prototype whose methods register callbacks with the host
// (`on_click`, `on_key_down`, `hover`, `when`, ...). Patching those methods while a guarded view
// method runs catches handlers registered inside render() bodies, not only the returned element.
const HANDLER_METHODS = [
  "on_click", "on_mouse_move", "on_window_mouse_move", "on_size_change", "on_hover",
  "on_key_down", "on_key_up", "on_modifiers_changed", "on_mouse_down", "on_mouse_up",
  "on_window_mouse_up", "on_mouse_down_out", "on_drop", "on_scroll_wheel", "on_pinch",
  "on_action", "on_item_click", "on_item_mouse_down", "on_change", "on_step", "on_open_change",
  "on_item_secondary_click",
  "on_confirm", "on_dismiss", "on_resize", "on_token_click", "on_token_hover", "on_link_click",
  "on_selection_change",
];
const SYNC_CALLBACK_METHODS = ["when", "hover"];
const ELEMENT_GUARDED = Symbol.for("collie.log.elementGuarded");

// InputState / TextareaState / EditorState in gpui-base register callbacks with `.on(event, fn)`
// on each instance (there is no shared prototype to patch). Wrap the constructor once per script
// build so every state that comes back registers its handlers inside guard() — with the cx
// argument guarded too — attributed to the context that created it.
const STATE_NEW_ORIGINAL = Symbol.for("collie.log.stateNewOriginal");
const stateContexts = new WeakMap();
function wrapStateCtor(ctor) {
  if (!ctor || typeof ctor.new !== "function") return;
  const original = ctor.new[STATE_NEW_ORIGINAL] ?? ctor.new;
  if (typeof original !== "function") return;
  const wrapped = function wrappedStateNew(...args) {
    const state = original.apply(this, args);
    try {
      if (state && (typeof state === "object" || typeof state === "function") && typeof state.on === "function") {
        stateContexts.set(state, currentGuardContext());
        const originalOn = state.on;
        Object.defineProperty(state, "on", {
          configurable: true,
          writable: true,
          value: function guardedStateOn(event, handler) {
            if (typeof handler !== "function") return originalOn.call(this, event, handler);
            const base = guardState.stack[guardState.stack.length - 1] ?? stateContexts.get(this) ?? currentGuardContext();
            const ctx = { ...base, event: `${base.event ?? "input"}.on:${String(event)}` };
            return originalOn.call(this, event, guard(handler, ctx));
          },
        });
      }
    } catch { /* a state that refuses an own `on` keeps its native handler */ }
    return state;
  };
  wrapped[STATE_NEW_ORIGINAL] = original;
  try { ctor.new = wrapped; } catch { /* a frozen host export keeps its own constructor */ }
}
for (const state of [gpuiBase, gpuiKit]) {
  for (const name of ["InputState", "TextareaState", "EditorState", "CalendarState", "SliderState", "OtpState", "DockArea"]) {
    wrapStateCtor(state?.[name]);
  }
}

function elementProto() {
  if (guardState.proto) return guardState.proto;
  try {
    const make = gpuiKit.div;
    const node = typeof make === "function" ? make() : null;
    const proto = node && typeof node === "object" ? Object.getPrototypeOf(node) : null;
    const usable = proto && proto !== Object.prototype && proto !== Function.prototype
      && HANDLER_METHODS.some((name) => typeof proto[name] === "function");
    if (usable) guardState.proto = proto;
  } catch { /* no builder prototype in this runtime or test mock */ }
  return guardState.proto;
}

/** Patch the gpui-kit builder prototype once: every callback registered through it, now or in a
 *  later async turn, is wrapped with guard() using the active (or last known) mod context. */
function installElementGuard() {
  if (guardState.installed) return guardState.proto;
  const proto = elementProto();
  if (!proto) return null;
  let patched = 0;
  for (const name of HANDLER_METHODS) {
    const original = proto[name];
    if (typeof original !== "function" || original[ELEMENT_GUARDED]) continue;
    const wrapped = function guardedHandler(...args) {
      const base = currentGuardContext();
      const ctx = { ...base, event: `${base.event ?? "callback"}.${name}` };
      const wrappedArgs = args.map((arg) => typeof arg === "function" ? guard(arg, ctx) : arg);
      return original.apply(this, wrappedArgs);
    };
    wrapped[ELEMENT_GUARDED] = true;
    try { proto[name] = wrapped; patched += 1; } catch { /* a frozen host prototype keeps its method */ }
  }
  for (const name of SYNC_CALLBACK_METHODS) {
    const original = proto[name];
    if (typeof original !== "function" || original[ELEMENT_GUARDED]) continue;
    const wrapped = function guardedSyncCallback(...args) {
      const base = currentGuardContext();
      const ctx = { ...base, event: `${base.event ?? "callback"}.${name}` };
      const wrappedArgs = args.map((arg) => typeof arg === "function"
        ? guard(arg, ctx, { rethrow: true, report: false })
        : arg);
      return original.apply(this, wrappedArgs);
    };
    wrapped[ELEMENT_GUARDED] = true;
    try { proto[name] = wrapped; patched += 1; } catch { /* a frozen host prototype keeps its method */ }
  }
  guardState.installed = patched > 0 || HANDLER_METHODS.every((name) => typeof proto[name] === "function" && proto[name][ELEMENT_GUARDED]);
  return proto;
}

/** Run `fn` with `context` at the top of the guard stack. */
function withElementGuard(context, fn) {
  installElementGuard();
  guardState.stack.push(context);
  const run = () => {
    try {
      return fn();
    } finally {
      guardState.stack.pop();
    }
  };
  return guardState.als ? guardState.als.run(context, run) : run();
}

installElementGuard();

/**
 * Wrap a mod's exported View class. Host entry points (init, update, render, cleanup, close) report
 * errors as crash records; internal methods and function fields only rethrow to the enclosing
 * boundary, so an error the mod catches and shows itself is not a crash. Element callbacks,
 * InputState `.on` handlers, cx.spawn/timer callbacks and cx arguments are guarded too, so
 * callbacks the mod hands to Herdr are covered without touching each call site.
 */
export function guardView(Base, mod, extra = {}) {
  const context = { mod, ...extra };
  guardState.fallback = context;
  installElementGuard();
  class Guarded extends Base {
    constructor(...args) {
      super(...args);
      guardState.fallback = context;
      viewInstances.add(this);
      guardOwnFields(this, context);
    }
  }
  const lifecycle = ["init", "update", "render", "cleanup", "close"];
  for (const name of lifecycle) {
    let original = null;
    for (let proto = Base.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      if (Object.prototype.hasOwnProperty.call(proto, name) && typeof proto[name] === "function") {
        original = proto[name];
        break;
      }
    }
    if (typeof original !== "function") continue;
    const guardedOriginal = guard(original, { ...context, event: name }, { rethrow: true });
    Object.defineProperty(Guarded.prototype, name, {
      configurable: true,
      writable: true,
      value: function guardedLifecycle(...args) {
        return withElementGuard({ ...context, event: name }, () => guardedOriginal.apply(this, args));
      },
    });
  }
  const seen = new Set(lifecycle);
  for (let proto = Base.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    const ctorName = proto.constructor && proto.constructor.name;
    if (ctorName === "View" || ctorName === "Object") break;
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (seen.has(key) || key === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (!descriptor || typeof descriptor.value !== "function") continue;
      seen.add(key);
      const guardedOriginal = guard(descriptor.value, { ...context, event: key }, { rethrow: true, report: false });
      Object.defineProperty(Guarded.prototype, key, {
        configurable: true,
        writable: true,
        value: function guardedMethod(...args) {
          return withElementGuard({ ...context, event: key }, () => guardedOriginal.apply(this, args));
        },
      });
    }
  }
  return Guarded;
}

/** A mod event record (source mod:<name>), delivered through the service or the incoming spool. */
export function modLog(mod, event, fields = {}) {
  if (isChecking()) return Promise.resolve(false);
  return deliver(buildModRecord(mod, { ...fields, event, level: fields.level ?? "info" }));
}
