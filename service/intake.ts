import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Json = Record<string, any>;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** What the source knows about the repository; Collie does not interpret it. */
function repoOf(input: Json): Json | undefined {
  const value = input.repo;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid repo");
  const out: Json = {};
  for (const key of ["url", "path", "name"]) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] !== "string" || !value[key] || value[key].length > 500) throw new Error(`invalid repo.${key}`);
    out[key] = value[key];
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
      || !/^[a-z][a-z0-9_-]{0,31}$/.test(item.kind) || typeof item.url !== "string" || !item.url || item.url.length > 1000) {
      throw new Error("invalid attachment");
    }
    if (item.title !== undefined && (typeof item.title !== "string" || item.title.length > 300)) throw new Error("invalid attachment title");
    return item.title === undefined ? { kind: item.kind, url: item.url } : { kind: item.kind, url: item.url, title: item.title };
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
 * derives the small durable Event shell. The coordinator/agent interprets it.
 */
export function intakeEvent(input: Json, stateDir: string): Json {
  if (input.id && input.data_ref && input.data_digest && input.merge) return input;

  const body = JSON.stringify(input);
  const sourceText = String(input.source ?? "external").trim().toLowerCase();
  const source = /^[a-z][a-z0-9_-]{0,63}$/.test(sourceText) ? sourceText : "external";
  const key = String(input.native_id ?? input.key ?? `sha256:${hash(body)}`).slice(0, 200);
  const typeText = String(input.event ?? input.type ?? "external.event");
  const type = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(typeText) && typeText.length <= 80
    ? typeText
    : "external.event";
  const subject = String(input.subject ?? `${source}:${key}`).trim().slice(0, 200) || `${source}:${key}`;
  // A Space is required: nothing may be filed under a Space by default, and Collie does not
  // guess one from a repository or a folder.
  const candidates = Array.isArray(input.space_candidates)
    ? input.space_candidates
    : input.space ? [input.space] : [];
  if (!candidates.length) throw new Error("generic intake requires space or space_candidates");
  const spaces = [...new Set(candidates.map((space: unknown) => String(space)))];
  if (spaces.some((space) => !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space))) throw new Error("invalid space");

  const id = `ev_${hash(`${source}:${type}:${key}`).slice(0, 16)}`;
  const directory = join(stateDir, "intake");
  mkdirSync(directory, { recursive: true });
  const dataRef = join(directory, `${id}.json`);
  writeFileSync(dataRef, body, { mode: 0o600 });
  const received = now();
  const revision = revisionOf(input.revision);
  return {
    id, source, key, type,
    object: { kind: "none", id: subject },
    title: `${type} ${subject}`.slice(0, 200),
    ...(repoOf(input) ? { repo: repoOf(input) } : {}),
    ...(attachmentsOf(input) ? { attachments: attachmentsOf(input) } : {}),
    ...(revision ? { revision } : {}),
    data_ref: dataRef,
    data_digest: `sha256:${hash(body)}`,
    hops: 0,
    received_at: received,
    merge: { lane_key: "", object_key: `none:${subject}`, first_seen_at: received, occurrences: 1 },
    space_candidates: spaces,
  };
}
