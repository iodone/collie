import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectionConfig, SourceConfig } from "./ingress-config.ts";

type Json = Record<string, any>;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const compact = (value: unknown, max: number): string => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** A title the Event invariants accept: no braces, and no leading blank or dash. */
const eventTitle = (value: unknown): string => compact(String(value ?? "").replace(/[{}]/g, ""), 200).replace(/^[\s-]+/, "");

const KINDS: Record<string, true> = { merge_request: true, issue: true };
const STATES: Record<string, true> = { opened: true, closed: true, all: true };

/** "60s", "2m", "500ms"; anything else is the default. */
export function parseEvery(value: string | undefined): number {
  const match = /^(\d+)(ms|s|m|h)$/.exec(String(value ?? "").trim());
  if (!match) return 60_000;
  const amount = Number(match[1]);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"];
  return Math.max(5_000, amount * unit);
}

/** How far back one poll reads: two intervals, and never less than five minutes, so a missed poll heals itself. */
export function lookbackFor(everyMs: number): number {
  return Math.max(everyMs * 2, 300_000);
}

/** Which Space a repository belongs to. An unmapped repository is refused, never guessed. */
export function spaceFor(source: SourceConfig, repo: string): string | null {
  const value = source.space_map?.[repo] || source.space;
  return typeof value === "string" && value ? value : null;
}

function baseUrl(connection: ConnectionConfig): string {
  const value = String(connection.api_base_url ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(value)) throw new Error(`connection api_base_url must be an http(s) URL, got ${value || "nothing"}`);
  return value;
}

/** The clone URL a repository is read from: the API's own origin plus the repository path. */
export function cloneUrl(connection: ConnectionConfig, repo: string): string {
  return `${new URL(baseUrl(connection)).origin}/${repo}.git`;
}

export function gitlabListUrl(connection: ConnectionConfig, repo: string, kind: string, state: string, since: string): string {
  const path = kind === "merge_request" ? "merge_requests" : "issues";
  const query = new URLSearchParams({ state, updated_after: since, order_by: "updated_at", sort: "desc", per_page: "50" });
  return `${baseUrl(connection)}/projects/${encodeURIComponent(repo)}/${path}?${query}`;
}

/**
 * The body an Event points at. It is rendered from a fixed field order so the same revision
 * always produces the same bytes: Ingress refuses a repeat whose digest differs.
 */
function canonicalBody(kind: string, repo: string, item: Json): string {
  const fields: Json = kind === "merge_request"
    ? {
        kind, repo, iid: item.iid ?? null, title: item.title ?? "", state: item.state ?? "",
        draft: item.draft === true, url: item.web_url ?? "", created_at: item.created_at ?? "",
        updated_at: item.updated_at ?? "", source_branch: item.source_branch ?? null,
        target_branch: item.target_branch ?? null, author: item.author?.username ?? null,
        labels: [...(Array.isArray(item.labels) ? item.labels : [])].map(String).sort(),
        description: item.description ?? "",
      }
    : {
        kind, repo, iid: item.iid ?? null, title: item.title ?? "", state: item.state ?? "",
        url: item.web_url ?? "", created_at: item.created_at ?? "", updated_at: item.updated_at ?? "",
        author: item.author?.username ?? null,
        labels: [...(Array.isArray(item.labels) ? item.labels : [])].map(String).sort(),
        description: item.description ?? "",
      };
  return `${JSON.stringify(fields, null, 2)}\n`;
}

export type Built = { event: Json } | { refused: string } | { error: string };

/** One polled object as a Collie Event. The key and the id come from the object's own state. */
export function buildEvent(input: {
  connection: ConnectionConfig; source: SourceConfig; repo: string; kind: string;
  item: Json; stateDir: string; now: string; provider: string;
}): Built {
  const { connection, source, repo, kind, item, stateDir, now, provider } = input;
  const updatedAt = typeof item.updated_at === "string" ? item.updated_at : "";
  const url = typeof item.web_url === "string" ? item.web_url : "";
  const iid = item.iid;
  if (!updatedAt || !url || iid === undefined || iid === null) return { error: `${repo} ${kind} without iid, updated_at or web_url` };
  const space = spaceFor(source, repo);
  if (!space) return { refused: repo };
  const objectKind = kind === "merge_request" ? "mr" : "issue";
  const objectId = kind === "merge_request" ? `${repo}!${iid}` : `${repo}#${iid}`;
  const key = `${objectId}@${updatedAt}`;
  const id = `ev_${hash(`${provider}:${key}`).slice(0, 16)}`;
  const body = canonicalBody(kind, repo, item);
  const directory = join(stateDir, "event-bodies");
  mkdirSync(directory, { recursive: true });
  const dataRef = join(directory, `${id}.md`);
  writeFileSync(dataRef, body, { mode: 0o600 });
  const opened = typeof item.created_at === "string" && item.created_at === updatedAt;
  return {
    event: {
      id,
      source: provider,
      key,
      type: `${kind}.${opened ? "opened" : "updated"}`,
      object: { kind: objectKind, id: objectId, url },
      repo: { path: repo, name: repo.split("/").pop() ?? repo, url: cloneUrl(connection, repo) },
      attachments: [{ kind: objectKind, url, title: eventTitle(item.title) }],
      revision: { kind: "updated_at", value: updatedAt },
      title: eventTitle(item.title),
      data_ref: dataRef,
      data_digest: `sha256:${hash(body)}`,
      hops: 0,
      received_at: now,
      merge: { lane_key: "", object_key: `${objectKind}:${objectId}`, first_seen_at: now, occurrences: 1 },
      space_candidates: [space],
    },
  };
}

export type Fetcher = (url: string, headers: Record<string, string>) => Promise<Json[]>;

const httpFetch: Fetcher = async (url, headers) => {
  const response = await fetch(url, { headers, redirect: "follow" });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
  const payload = await response.json();
  return Array.isArray(payload) ? payload : [];
};

export type PollResult = { events: Json[]; refused: string[]; errors: string[] };

/**
 * Read one source once: every repository, every kind, every state. Nothing is remembered between
 * polls except the counts the page shows; a repeated object is dropped by Ingress on `source + key`.
 */
export async function pollSource(input: {
  connection: ConnectionConfig; source: SourceConfig; token: string; stateDir: string; now: Date;
  provider?: string; fetchItems?: Fetcher;
}): Promise<PollResult> {
  const { connection, source, token, stateDir, now } = input;
  const provider = input.provider ?? connection.provider ?? "gitlab";
  const fetchItems = input.fetchItems ?? httpFetch;
  const repos = (source.repos ?? []).filter((repo) => typeof repo === "string" && repo);
  if (!repos.length) return { events: [], refused: [], errors: ["source has no repos"] };
  const kinds = (source.kinds?.length ? source.kinds : ["merge_request"]).filter((kind) => KINDS[kind] === true);
  if (!kinds.length) return { events: [], refused: [], errors: ["source has no supported kinds"] };
  const states = (source.states?.length ? source.states : ["opened"]).filter((state) => STATES[state] === true);
  if (!states.length) return { events: [], refused: [], errors: ["source has no supported states"] };
  const since = new Date(now.getTime() - lookbackFor(parseEvery(source.every))).toISOString();
  const headers = provider === "gitlab"
    ? { "private-token": token, accept: "application/json" }
    : { authorization: `Bearer ${token}`, accept: "application/json" };
  const events: Json[] = [];
  const refused: string[] = [];
  const errors: string[] = [];
  for (const repo of repos) {
    for (const kind of kinds) {
      for (const state of states) {
        let items: Json[];
        try {
          items = await fetchItems(gitlabListUrl(connection, repo, kind, state, since), headers);
        } catch (error) {
          errors.push(`${repo} ${kind}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        for (const item of items) {
          const built = buildEvent({ connection, source, repo, kind, item, stateDir, now: now.toISOString(), provider });
          if ("event" in built) events.push(built.event);
          else if ("refused" in built) { if (!refused.includes(built.refused)) refused.push(built.refused); }
          else errors.push(built.error);
        }
      }
    }
  }
  return { events, refused, errors };
}

export type PollRecord = {
  last_polled_at: string | null;
  last_event_at: string | null;
  last_error: string | null;
  counts: { accepted: number; merged: number; duplicate: number; recorded: number; refused: number };
};

const emptyRecord = (): PollRecord => ({
  last_polled_at: null, last_event_at: null, last_error: null,
  counts: { accepted: 0, merged: 0, duplicate: 0, recorded: 0, refused: 0 },
});

export const pollStatePath = (stateDir: string): string => join(stateDir, "poll.json");

export function readPollState(stateDir: string): Record<string, PollRecord> {
  const path = pollStatePath(stateDir);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const sources = raw && typeof raw === "object" && raw.sources && typeof raw.sources === "object" ? raw.sources : {};
    const out: Record<string, PollRecord> = {};
    for (const [name, value] of Object.entries(sources as Json)) {
      const record = value as Json;
      out[name] = {
        last_polled_at: typeof record.last_polled_at === "string" ? record.last_polled_at : null,
        last_event_at: typeof record.last_event_at === "string" ? record.last_event_at : null,
        last_error: typeof record.last_error === "string" ? record.last_error : null,
        counts: { ...emptyRecord().counts, ...(record.counts ?? {}) },
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function writePollState(stateDir: string, state: Record<string, PollRecord>): void {
  const path = pollStatePath(stateDir);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, sources: state }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

export function emptyPollRecord(): PollRecord {
  return emptyRecord();
}
