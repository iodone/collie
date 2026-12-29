import type { ConnectionConfig } from "../ingress-config.ts";
import type { ObjectFacts } from "../../kernel/input-shape.ts";

/** What one item says in this provider's own shape: what identifies it, and the fields a body
 * quotes — the branches an MR runs between and the description it carries. */
export type ProviderItem = {
  iid: string | number;
  url: string;
  created_at?: string;
  updated_at: string;
  title?: string;
  source_branch?: string | null;
  target_branch?: string | null;
  description?: string;
};

/**
 * One external system Collie can read. To add a system, add a file here and register it in
 * index.ts: the URL for one list call, the headers its token needs, and how one item becomes
 * a Collie object.
 */
export type Provider = {
  name: string;
  kinds: Record<string, true>;
  states: Record<string, true>;
  listUrl(connection: ConnectionConfig, repo: string, kind: string, state: string, since: string, until?: string): string;
  headers(token: string): Record<string, string>;
  /** The item in this provider's own shape. */
  read(item: Record<string, any>): ProviderItem;
  /** What the item says about the object itself, in Collie's own field names. */
  facts(item: Record<string, any>): ObjectFacts;
  /** Notes on one object, when the provider has no repository-level comments list. */
  expandNotes?(connection: ConnectionConfig, repo: string, item: Record<string, any>): string;
};
