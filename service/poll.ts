import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectionConfig, SourceConfig } from "./ingress-config.ts";
import { providerFor } from "./providers/index.ts";
import { buildMessage, messageId, messageKey, type MessageObject, type MessageRevision } from "../kernel/message-shape.ts";

type Json = Record<string, any>;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const compact = (value: unknown, max: number): string => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** A title the Event invariants accept: no braces, and no leading blank or dash. */
const eventTitle = (value: unknown): string => compact(String(value ?? "").replace(/[{}]/g, ""), 200).replace(/^[\s-]+/, "");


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
  const url = typeof item.web_url === "string" ? item.web_url : typeof item.html_url === "string" ? item.html_url : "";
  const iid = kind === "note" ? item.id : item.iid;
  if (!updatedAt || !url || iid === undefined || iid === null) return { error: `${repo} ${kind} without id, updated_at or url` };
  const space = spaceFor(source, repo);
  if (!space) return { refused: repo };
  const objectKind = kind === "merge_request" ? "mr" : kind === "note" ? "note" : "issue";
  const objectId = kind === "merge_request" ? `${repo}!${iid}` : kind === "note" ? `${repo}#note:${iid}` : `${repo}#${iid}`;
  const object: MessageObject = { kind: objectKind, id: objectId, url };
  const revision: MessageRevision = { kind: "updated_at", value: updatedAt };
  const id = messageId(provider, messageKey(object, revision));
  const body = canonicalBody(kind, repo, item);
  const directory = join(stateDir, "event-bodies");
  mkdirSync(directory, { recursive: true });
  const dataRef = join(directory, `${id}.md`);
  writeFileSync(dataRef, body, { mode: 0o600 });
  const opened = typeof item.created_at === "string" && item.created_at === updatedAt;
  return {
    event: buildMessage({
      source: provider,
      type: `${kind}.${opened ? "opened" : "updated"}`,
      object,
      revision,
      title: eventTitle(kind === "note" ? item.body ?? item.title : item.title),
      repo: { path: repo, name: repo.split("/").pop() ?? repo, url: cloneUrl(connection, repo) },
      attachments: [{ kind: objectKind, url, title: eventTitle(item.title) }],
      space_candidates: [space],
      data_ref: dataRef,
      data_digest: `sha256:${hash(body)}`,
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

export type PollResult = { events: Json[]; refused: string[]; errors: string[] };

/**
 * Read one source once: every repository, every kind, every state. Nothing is remembered between
 * polls except the counts the page shows; a repeated object is dropped by Ingress on `source + key`.
 */
export async function pollSource(input: {
  connection: ConnectionConfig; source: SourceConfig; token: string; stateDir: string; now: Date;
  every?: string; provider?: string; fetchItems?: Fetcher;
}): Promise<PollResult> {
  const { connection, source, token, stateDir, now } = input;
  const provider = input.provider ?? connection.provider ?? "gitlab";
  const fetchItems = input.fetchItems ?? httpFetch;
  const repos = (source.repos ?? []).filter((repo) => typeof repo === "string" && repo);
  if (!repos.length) return { events: [], refused: [], errors: ["source has no repos"] };
  const system = providerFor(provider);
  const kinds = (source.kinds?.length ? source.kinds : ["merge_request", "issue"]).filter((kind) => system.kinds[kind] === true);
  if (!kinds.length) return { events: [], refused: [], errors: ["source has no supported kinds"] };
  const states = (source.states?.length ? source.states : ["opened"]).filter((state) => system.states[state] === true);
  if (!states.length) return { events: [], refused: [], errors: ["source has no supported states"] };
  const since = new Date(now.getTime() - lookbackFor(parseEvery(input.every))).toISOString();
  const headers = system.headers(token);
  const events: Json[] = [];
  const refused: string[] = [];
  const errors: string[] = [];
  for (const repo of repos) {
    for (const kind of kinds) {
      for (const state of states) {
        let items: Json[];
        try {
          items = await fetchItems(system.listUrl(connection, repo, kind, state, since), headers);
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
