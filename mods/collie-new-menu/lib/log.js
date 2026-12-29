// Mod-side crash capture and the shared guard(). A mod cannot install a global error hook (the
// Herdr runtime has no window.onerror or process.on), so a mod's entry points, methods and cx
// callbacks run inside guard(fn, context). Records go through the installed `collie log write`
// (the service's /log/write route); when the service is down that CLI drops one file per record
// into logs/incoming/, which the service merges on its next tick. Copied into each mod by
// bin/collie-sync: edit lib/log.js, never a copy.

import * as herdr from "herdr";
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
const INCOMING = () => `${homeDir().replace(/\/+$/, "")}/.local/state/collie/logs/incoming`;
const execFile = (...args) => {
  if (typeof herdr.exec !== "function") throw new Error("herdr exec is unavailable");
  return herdr.exec(...args);
};
const cxProxies = new WeakMap();
const guardedProxies = new WeakSet();
const guardedElements = new WeakMap();

let dropped = 0;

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
    const result = await execFile("sh", ["-c", 'mkdir -p "$1" && printf "%s\\n" "$2" > "$1/$3"', "x", dir, payload, name]);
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
  return function guarded(...args) {
    if (isChecking()) return fn.apply(this, args);
    const wrappedArgs = args.map((arg) => (looksLikeCx(arg) ? guardCx(arg, ctx) : arg));
    try {
      const result = fn.apply(this, wrappedArgs);
      if (result && typeof result.then === "function") {
        return result.then(undefined, (error) => {
          void reportCrash(error, ctx);
          if (rethrow) throw error;
          return undefined;
        });
      }
      return result;
    } catch (error) {
      void reportCrash(error, ctx);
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
  if (guardedProxies.has(cx)) return cx;
  if (cxProxies.has(cx)) return cxProxies.get(cx);
  const mod = typeof context === "string" ? context : context?.mod ?? "unknown";
  const ctx = contextOf(mod, context);
  const proxy = new Proxy(cx, {
    get(target, prop) {
      if (prop === "spawn") {
        const spawn = Reflect.get(target, prop, target);
        if (typeof spawn === "function") {
          const event = ctx.event ? `${ctx.event}.spawn` : "spawn";
          return (body, ...rest) => spawn.call(target, guard(body, { ...ctx, event }), ...rest);
        }
      }
      if (prop === "timer") {
        const timer = Reflect.get(target, prop, target);
        if (!timer || typeof timer !== "object") return timer;
        return new Proxy(timer, {
          get(t, p) {
            const fn = Reflect.get(t, p, t);
            if (["every", "after", "once", "interval"].includes(String(p)) && typeof fn === "function") {
              const event = ctx.event ? `${ctx.event}.${String(p)}` : `timer.${String(p)}`;
              return (ms, callback, ...rest) => fn.call(t, ms, guard(callback, { ...ctx, event }), ...rest);
            }
            return typeof fn === "function" ? fn.bind(t) : fn;
          },
        });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  cxProxies.set(cx, proxy);
  guardedProxies.add(proxy);
  return proxy;
}

function guardElement(node, context, event) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  if (guardedElements.has(node)) return guardedElements.get(node);
  const proxy = new Proxy(node, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return function guardedBuilder(...args) {
        const name = String(prop);
        const handler = /^on_/.test(name) || name === "hover" || name === "when";
        const wrapped = args.map((arg) => {
          if (handler && typeof arg === "function") return guard(arg, { ...context, event: `${event}.${name}` });
          return looksLikeCx(arg) ? guardCx(arg, context) : arg;
        });
        const result = value.apply(target, wrapped);
        if (result === target) return proxy;
        return result && typeof result === "object" ? guardElement(result, context, event) : result;
      };
    },
  });
  guardedElements.set(node, proxy);
  return proxy;
}

/**
 * Wrap a mod's exported View class: init, render, cleanup, every class method and every
 * instance function field run inside guard(); cx.spawn/timer callbacks and cx arguments are
 * guarded too, so callbacks the mod hands to Herdr are covered without touching each call site.
 */
export function guardView(Base, mod, extra = {}) {
  const context = { mod, ...extra };
  class Guarded extends Base {
    constructor(...args) {
      super(...args);
      for (const key of Object.getOwnPropertyNames(this)) {
        if (key === "constructor") continue;
        const descriptor = Object.getOwnPropertyDescriptor(this, key);
        if (!descriptor || typeof descriptor.value !== "function") continue;
        const original = descriptor.value;
        this[key] = guard(function guardedField(...callArgs) {
          return original.apply(this, callArgs);
        }, { ...context, event: key }, { rethrow: true });
      }
    }
  }
  const lifecycle = ["init", "render", "cleanup"];
  for (const name of lifecycle) {
    const original = Base.prototype[name];
    if (typeof original !== "function") continue;
    Object.defineProperty(Guarded.prototype, name, {
      configurable: true,
      writable: true,
      value: function guardedLifecycle(...args) {
        const result = guard(original, { ...context, event: name }, { rethrow: true }).apply(this, args);
        return name === "render" ? guardElement(result, context, name) : result;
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
      const original = descriptor.value;
      Object.defineProperty(Guarded.prototype, key, {
        configurable: true,
        writable: true,
        value: function guardedMethod(...args) {
          return guard(original, { ...context, event: key }, { rethrow: true }).apply(this, args);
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
