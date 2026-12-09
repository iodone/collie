import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { buildMessage, messageId, messageKey, type MessageObject } from "../kernel/message-shape.ts";

type Json = Record<string, any>;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A source-controlled string that ends up in a brief or a prompt: one line, no control characters. */
function line(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`invalid ${field}`);
  }
  return value;
}

/** What changed this time: a declared `change`, else the webhook's action and changed keys. */
function changeOf(input: Json): Json | "unknown" {
  const declared = input.change;
  if (declared === "unknown") return "unknown";
  if (declared !== undefined && declared !== null) {
    if (typeof declared !== "object" || Array.isArray(declared)) throw new Error("invalid change");
    const { action, fields } = declared as Json;
    if (typeof action !== "string" || !action || action.length > 40) throw new Error("invalid change.action");
    if (!Array.isArray(fields) || fields.some((field) => typeof field !== "string" || !field || field.length > 40)) {
      throw new Error("invalid change.fields");
    }
    return { action, fields: fields.map(String) };
  }
  const action = typeof input.action === "string" && input.action ? input.action.slice(0, 40) : null;
  if (!action) return "unknown";
  const changed = input.changes && typeof input.changes === "object" && !Array.isArray(input.changes)
    ? Object.keys(input.changes).sort().slice(0, 40)
    : [];
  return { action, fields: changed };
}

/** What the envelope says about the object itself; a field it does not carry is `null`. */
function factsOf(input: Json): Json {
  const names = (value: unknown): string[] =>
    (Array.isArray(value) ? value : []).map((item) => String(item)).filter(Boolean).slice(0, 20);
  const text = (value: unknown, max: number): string | null =>
    typeof value === "string" && value ? value.slice(0, max) : null;
  return {
    state: text(input.state, 40),
    author: text(input.author, 200),
    labels: (Array.isArray(input.labels) ? input.labels : []).map(String).filter(Boolean).slice(0, 50),
    draft: typeof input.draft === "boolean" ? input.draft : null,
    assignees: names(input.assignees),
    reviewers: names(input.reviewers),
    milestone: text(input.milestone, 200),
    merge_status: text(input.merge_status, 40),
  };
}

/** What the envelope says the message is about. A source that names no object says `none`. */
function objectOf(input: Json): MessageObject {
  const value = input.object;
  if (value !== undefined && value !== null) {
    if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid object");
    const { kind, id, url } = value as Json;
    if (typeof kind !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(kind)) throw new Error("invalid object.kind");
    if (typeof id !== "string" || !id || id.length > 240) throw new Error("invalid object.id");
    if (url !== undefined && url !== null) return { kind, id, url: line(url, "object.url", 1000) };
    return { kind, id };
  }
  const subject = String(input.subject ?? "").trim().slice(0, 200);
  if (!subject) throw new Error("intake requires object or subject");
  return { kind: "none", id: subject };
}

/** What the source knows about the repository; Collie does not interpret it. */
function repoOf(input: Json): Json | undefined {
  const value = input.repo;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid repo");
  const out: Json = {};
  for (const key of ["url", "path", "name"]) {
    if (value[key] === undefined || value[key] === null) continue;
    out[key] = line(value[key], `repo.${key}`, 500);
  }
  return Object.keys(out).length ? out : undefined;
}

/** References the source already has (an MR, an issue, a note, a diff); the body stays in data_ref. */
function attachmentsOf(input: Json): Json[] | undefined {
  const value = input.attachments;
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 20) throw new Error("invalid attachments");
  return value.map((item) => {
    if (typeof item !== "object" || Array.isArray(item) || typeof item.kind !== "string"
      || !/^[a-z][a-z0-9_-]{0,31}$/.test(item.kind)) {
      throw new Error("invalid attachment");
    }
    const url = line(item.url, "attachment url", 1000);
    if (item.title !== undefined && (typeof item.title !== "string" || item.title.length > 300)) throw new Error("invalid attachment title");
    return item.title === undefined ? { kind: item.kind, url } : { kind: item.kind, url, title: item.title };
  });
}

/** A source declares what version of the thing it is talking about; Collie only compares it. */
function revisionOf(value: unknown): Json | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid revision: expected an object");
  const { kind, value: current, ref } = value as Json;
  if (typeof kind !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(kind)) throw new Error("invalid revision kind");
  if (typeof current !== "string" || !current || current.length > 200) throw new Error("invalid revision value");
  if (ref !== undefined && (typeof ref !== "string" || ref.length > 200)) throw new Error("invalid revision ref");
  return ref === undefined ? { kind, value: current } : { kind, value: current, ref };
}
const now = (): string => new Date().toISOString();

/**
 * One generic intake for open-ended external envelopes. Collie does not know
 * flume or any vendor schema here: it persists the envelope as data and only
 * derives the small durable Message shell. The coordinator/agent interprets it.
 */
/**
 * A caller-supplied body is read by the Coordinator and by a Task, so it may only be a file Collie
 * itself wrote: without this an app key (or a file dropped into the intake directory) could point
 * `data_ref` at any absolute path on the machine.
 */
export function assertBodyInside(stateDir: string, input: Json): void {
  const ref = typeof input.data_ref === "string" ? input.data_ref : "";
  if (!ref.startsWith("/")) return; // the invariants refuse this later
  const root = resolve(stateDir);
  const target = resolve(ref);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`data_ref must be a file inside ${root}, got ${target}`);
  }
}

export function intakeEvent(input: Json, stateDir: string): Json {
  if (input.id && input.data_ref && input.data_digest && input.merge) {
    assertBodyInside(stateDir, input);
    return input;
  }

  // A delivery id is not part of the Message: the same object at the same version, redelivered
  // under a new id, has to produce the same body and therefore the same digest.
  const { native_id: _delivery, key: _deliveryKey, ...facts } = input;
  const body = JSON.stringify(facts);
  const sourceText = String(input.source ?? "external").trim().toLowerCase();
  const source = /^[a-z][a-z0-9_-]{0,63}$/.test(sourceText) ? sourceText : "external";
  const typeText = String(input.event ?? input.type ?? "external.event");
  const type = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(typeText) && typeText.length <= 80
    ? typeText
    : "external.event";
  const object = objectOf(input);
  // A Space is required: nothing may be filed under a Space by default, and Collie does not
  // guess one from a repository or a folder.
  const candidates = Array.isArray(input.space_candidates)
    ? input.space_candidates
    : input.space ? [input.space] : [];
  if (!candidates.length) throw new Error("generic intake requires space or space_candidates");
  const spaces = [...new Set(candidates.map((space: unknown) => String(space)))];
  if (spaces.some((space) => !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space))) throw new Error("invalid space");
  // Identity is the object plus the version it is at. Without a revision Collie cannot tell a
  // redelivery from an update, so it refuses instead of filing a Case it may never close.
  const revision = revisionOf(input.revision);
  if (!revision) throw new Error("intake requires revision {kind, value}: identity is the object plus its version");

  const id = messageId(source, messageKey(object, revision));
  const digest = hash(body);
  const directory = join(stateDir, "intake");
  mkdirSync(directory, { recursive: true });
  // Named by its own digest: a later delivery of the same identity cannot overwrite the body the
  // ledger recorded, and every data_ref keeps matching its own data_digest.
  const dataRef = join(directory, `${id}.${digest.slice(0, 16)}.json`);
  writeFileSync(dataRef, body, { mode: 0o600 });
  const received = now();
  return buildMessage({
    source, type, object, revision,
    title: `${type} ${object.id}`.slice(0, 200),
    ...(repoOf(input) ? { repo: repoOf(input) } : {}),
    ...(attachmentsOf(input) ? { attachments: attachmentsOf(input) } : {}),
    facts: factsOf(input),
    change: changeOf(input),
    space_candidates: spaces,
    data_ref: dataRef,
    data_digest: `sha256:${digest}`,
    received_at: received,
  });
}
