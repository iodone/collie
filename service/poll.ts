import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectionConfig, SourceConfig } from "./ingress-config.ts";
import { providerFor } from "./providers/index.ts";
import type { ProviderItem } from "./providers/types.ts";
import { buildMessage, messageId, messageKey, type MessageObject, type MessageRevision, type ObjectFacts } from "../kernel/message-shape.ts";
import { changedFields, readPollState, type Sighting } from "./poll-state.ts";

type Json = Record<string, any>;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
/** A provider decides how large a body is; this is where that stops being unbounded. */
const MAX_BODY_BYTES = 512 * 1024;
const compact = (value: unknown, max: number): string => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** A title the Event invariants accept: no braces, and no leading blank or dash. */
const eventTitle = (value: unknown): string => compact(String(value ?? "").replace(/[{}]/g, ""), 200).replace(/^[\s-]+/, "");

/** The object a polled item is about, in Collie's own naming. One owner: build and state agree.
 * The id is the provider's own (`read().iid`), never a vendor's field name read here. */
export function objectIdFor(repo: string, kind: string, iid: string | number): string {
  return kind === "merge_request" ? `${repo}!${iid}` : kind === "note" ? `${repo}#note:${iid}` : `${repo}#${iid}`;
}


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

/** Which Space a repository belongs to. An unmapped repository is refused, never guessed. A
 * repository that names its own mapping does not fall back to the source's Space — not even when
 * that mapping is empty, which is how one repository of a multi-repository source is refused
 * while the others keep the default. */
export function spaceFor(source: SourceConfig, repo: string): string | null {
  const map = source.space_map ?? {};
  const value = Object.prototype.hasOwnProperty.call(map, repo) ? map[repo] : source.space;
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


/**
 * The body a Message points at: the curated fields in a fixed order, plus the provider's raw
 * object under `raw`, so nothing the API returned is lost. The same revision normally renders the
 * same bytes; a provider that reports a volatile field (a merge status, say) for an unchanged
 * revision produces a different body, which the pipeline treats as a duplicate with drift.
 */
function canonicalBody(kind: string, repo: string, item: Json, read: ProviderItem, facts: ObjectFacts): string {
  // Every curated value comes from the provider's own view: `read` for what identifies the item,
  // `facts` for what it says about the object. Nothing here reads a vendor's field names, so a
  // GitHub pull and a GitLab merge request quote the same keys with their own values.
  const fields: Json = {
    kind, repo, iid: read.iid ?? null, title: read.title ?? "", state: facts.state ?? "",
    ...(kind === "merge_request"
      ? {
        draft: facts.draft === true, url: read.url ?? "", created_at: read.created_at ?? "",
        updated_at: read.updated_at ?? "", source_branch: read.source_branch ?? null,
        target_branch: read.target_branch ?? null, author: facts.author ?? null,
        labels: facts.labels ?? [], description: read.description ?? "",
      }
      : {
        url: read.url ?? "", created_at: read.created_at ?? "", updated_at: read.updated_at ?? "",
        author: facts.author ?? null, labels: facts.labels ?? [], description: read.description ?? "",
      }),
  };
  return `${JSON.stringify({ ...fields, raw: item }, null, 2)}\n`;
}

export type Built = { event: Json } | { refused: string } | { error: string };

/** One polled object as a Collie Message. The key and the id come from the object's own state. */
export function buildEvent(input: {
  connection: ConnectionConfig; source: SourceConfig; repo: string; kind: string;
  item: Json; stateDir: string; now: string; provider: string;
  /** The source's name in sources.json; its Messages and its remembered objects live under it. */
  name?: string;
  /** What this source last reported about the object, when it has reported before. */
  previous?: { revision: string; facts: ObjectFacts };
}): Built {
  const { connection, source, repo, kind, item, stateDir, now, provider } = input;
  // A source is the unit that declares things (its Space, its repo_dirs, its rules), so it is also
  // the dedupe namespace: two sources reading one repository are two Messages, not one.
  const sourceName = input.name ?? provider;
  // The provider names its own item's id, url, timestamps and title; nothing here reads a
  // vendor's field names. GitHub calls them `number` and `html_url`, GitLab `iid` and `web_url`.
  const read = providerFor(provider).read(item);
  const facts = providerFor(provider).facts(item);
  const updatedAt = typeof read.updated_at === "string" ? read.updated_at : "";
  const url = typeof read.url === "string" ? read.url : "";
  const iid = read.iid;
  if (!updatedAt || !url || iid === undefined || iid === null) return { error: `${repo} ${kind} without id, updated_at or url` };
  const space = spaceFor(source, repo);
  if (!space) return { refused: repo };
  const objectKind = kind === "merge_request" ? "mr" : kind === "note" ? "note" : "issue";
  const objectId = objectIdFor(repo, kind, iid);
  const object: MessageObject = { kind: objectKind, id: objectId, url };
  const revision: MessageRevision = { kind: "updated_at", value: updatedAt };
  const id = messageId(sourceName, messageKey(object, revision));
  const body = canonicalBody(kind, repo, item, read, facts);
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) return { error: `${repo} ${kind} ${objectId}: body over ${MAX_BODY_BYTES} bytes` };
  const digest = hash(body);
  const directory = join(stateDir, "event-bodies");
  mkdirSync(directory, { recursive: true });
  // Named by its own digest: a provider that reports a volatile field for an unchanged revision
  // cannot overwrite the body the ledger recorded.
  const dataRef = join(directory, `${id}.${digest.slice(0, 16)}.md`);
  writeFileSync(dataRef, body, { mode: 0o600 });
  const opened = typeof read.created_at === "string" && read.created_at === updatedAt;
  const seenBefore = input.previous && input.previous.revision !== updatedAt ? input.previous : undefined;
  // A repository's local directory is declared, never inferred: the source says where it lives,
  // or the pipeline asks.
  const repodir = typeof source.repo_dirs?.[repo] === "string" && source.repo_dirs[repo] ? source.repo_dirs[repo] : undefined;
  return {
    event: buildMessage({
      source: sourceName,
      type: `${kind}.${opened ? "opened" : "updated"}`,
      object,
      revision,
      title: eventTitle(read.title),
      repo: { path: repo, name: repo.split("/").pop() ?? repo, url: cloneUrl(connection, repo) },
      ...(repodir ? { repodir } : {}),
      space_candidates: [space],
      facts,
      // A source that has never reported this object says "opened"; one that has says which
      // fields moved. A re-read of the same revision says nothing new.
      change: seenBefore
        ? { action: "updated", fields: changedFields(seenBefore.facts, facts) }
        : opened || !input.previous ? { action: "opened", fields: [] } : "unknown",
      data_ref: dataRef,
      data_digest: `sha256:${digest}`,
      received_at: now,
    }),
  };
}

export type Fetcher = (url: string, headers: Record<string, string>) => Promise<Json[]>;

const httpFetch: Fetcher = async (url, headers) => {
  const response = await fetch(url, { headers, redirect: "follow" });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
  const payload = await response.json();
  return Array.isArray(payload) ? payload : [];
};

export type PollResult = { events: Json[]; refused: string[]; errors: string[]; remembered: Sighting[] };

/**
 * Read one source once: every repository, every kind, every state. What is remembered between
 * polls is the version and the facts of each object this source reported, so the next poll can say
 * what changed; a repeated object is dropped by Ingress on `source + key`.
 */
export async function pollSource(input: {
  connection: ConnectionConfig; source: SourceConfig; token: string; stateDir: string; db: Database; now: Date;
  every?: string; provider?: string; fetchItems?: Fetcher;
  /** The source's name in sources.json; its remembered objects live under that name. */
  name?: string;
}): Promise<PollResult> {
  const { connection, source, token, stateDir, db, now } = input;
  const provider = input.provider ?? connection.provider ?? "gitlab";
  const fetchItems = input.fetchItems ?? httpFetch;
  const stateName = input.name ?? provider;
  const repos = (source.repos ?? []).filter((repo) => typeof repo === "string" && repo);
  if (!repos.length) return { events: [], refused: [], errors: ["source has no repos"], remembered: [] };
  const system = providerFor(provider);
  const kinds = (source.kinds?.length ? source.kinds : ["merge_request", "issue"]).filter((kind) => system.kinds[kind] === true);
  if (!kinds.length) return { events: [], refused: [], errors: ["source has no supported kinds"], remembered: [] };
  const states = (source.states?.length ? source.states : ["opened"]).filter((state) => system.states[state] === true);
  if (!states.length) return { events: [], refused: [], errors: ["source has no supported states"], remembered: [] };
  const since = new Date(now.getTime() - lookbackFor(parseEvery(input.every))).toISOString();
  const headers = system.headers(token);
  const state = readPollState(db, stateName);
  const remembered: Sighting[] = [];
  const events: Json[] = [];
  const refused: string[] = [];
  const errors: string[] = [];
  for (const repo of repos) {
    for (const kind of kinds) {
      for (const stateName2 of states) {
        let items: Json[];
        try {
          items = await fetchItems(system.listUrl(connection, repo, kind, stateName2, since), headers);
        } catch (error) {
          errors.push(`${repo} ${kind}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        // A note is a comment: on GitHub the list is the comments; on GitLab it is the MRs, and
        // each of those carries its own notes list.
        const objects = kind === "note" && system.expandNotes
          ? (await Promise.all(items.map(async (item) => {
              try { return await fetchItems(system.expandNotes(connection, repo, item), headers); }
              catch { return []; }
            }))).flat()
          : items;
        for (const item of objects) {
          const objectId = objectIdFor(repo, kind, system.read(item).iid);
          const built = buildEvent({
            connection, source, repo, kind, item, stateDir, now: now.toISOString(), provider,
            name: stateName,
            ...(state.objects[objectId] ? { previous: state.objects[objectId] } : {}),
          });
          if ("event" in built) {
            events.push(built.event);
            // Every sighting refreshes seen_at, so eviction drops what a source stopped reporting
            // rather than what it has been reporting unchanged for the longest.
            remembered.push({ objectId, revision: built.event.revision.value, facts: system.facts(item), seen_at: now.toISOString() });
          } else if ("refused" in built) { if (!refused.includes(built.refused)) refused.push(built.refused); }
          else errors.push(built.error);
        }
      }
    }
  }
  return { events, refused, errors, remembered };
}
