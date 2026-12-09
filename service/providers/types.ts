import type { ConnectionConfig } from "../ingress-config.ts";

/**
 * One external system Collie can read. To add a system, add a file here and register it in
 * index.ts: the URL for one list call, the headers its token needs, and how one item becomes
 * a Collie object.
 */
export type Provider = {
  name: string;
  kinds: Record<string, true>;
  states: Record<string, true>;
  listUrl(connection: ConnectionConfig, repo: string, kind: string, state: string, since: string): string;
  headers(token: string): Record<string, string>;
  /** The item's id, url and timestamps in this provider's own shape. */
  read(item: Record<string, any>): { iid: string | number; url: string; created_at?: string; updated_at: string; title?: string };
  /** Notes on one object, when the provider has no repository-level comments list. */
  expandNotes?(connection: ConnectionConfig, repo: string, item: Record<string, any>): string;
};
