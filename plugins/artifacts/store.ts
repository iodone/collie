// Collie's artifact store on disk: where a folder's artifacts are listed, where a version's files
// are kept, and what a read of them returns. IO only; the words are the kernel's.

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { ArtifactError, pyRepr, slugOf, type Json } from "../../kernel/artifacts.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

export type ArtifactsHome = {
  home: string;
  /** The store this CLI reads and writes: $COLLIE_ARTIFACTS_HOME, else ~/.local/share/collie/artifacts. */
  store: string;
  files: string;
  /** The mod folder's own files (its guide, its Mark up, its recipe view). */
  modDir: string;
};

export function artifactsHome(input: { env: Record<string, string | undefined>; home: string; modDir: string }): ArtifactsHome {
  const env = input.env.COLLIE_ARTIFACTS_HOME;
  const store = env ? resolve(expandUser(env, input.home)) : join(input.home, ".local", "share", "collie", "artifacts");
  return { home: input.home, store, files: join(store, "files"), modDir: input.modDir };
}

export function expandUser(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

export type Located = { folder: string; kind: string; name: string; slug?: string };

/** Where a folder's artifacts live (the same rule as herdr-task): a repo's main worktree, or the folder itself. */
export async function locate(input: { path?: string | null; cwd: string; home: string; run: RuntimeRunner }): Promise<Located> {
  const asked = expandUser(input.path || input.cwd, input.home);
  let path: string;
  try { path = realpathSync(asked); } catch { path = resolve(asked); }
  if (!isDir(path)) throw new ArtifactError(`No such folder: ${path}`);
  let out = "";
  try {
    out = (await input.run("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"])).trim();
  } catch { out = ""; }
  const lines = out ? out.split("\n") : [];
  if (lines.length === 2) {
    const [common, top] = lines;
    const main = common.endsWith("/.git") ? common.slice(0, -5) : top;
    return { folder: main, kind: "repo", name: basename(main) || "/" };
  }
  return { folder: path, kind: "folder", name: path === input.home ? "~" : (basename(path) || "/") };
}

const isDir = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

/** The folder-list files in a store (~/.…/artifacts/<slug>.json). */
export function listFiles(store: string): string[] {
  try { return readdirSync(store).filter((name) => name.endsWith(".json")).sort(); } catch { return []; }
}

/** The slug and list path for a folder in Collie's store: a slug already taken by another folder gets a short hash. */
export function storePath(store: string, folder: string, home: string): { slug: string; path: string } {
  let slug = slugOf(folder, home);
  let path = join(store, `${slug}.json`);
  if (existsSync(path)) {
    try {
      const held = JSON.parse(readFileSync(path, "utf8")).folder;
      if (held !== null && held !== undefined && held !== folder) {
        slug = `${slug}-${createHash("sha1").update(folder).digest("hex").slice(0, 6)}`;
      }
    } catch { /* an unreadable list keeps the plain slug */ }
  }
  return { slug, path: join(store, `${slug}.json`) };
}

export type OpenStore = { path: string; slug: string; data: Json };

/** One folder's artifacts as the store holds them. Read-only: a list is replaced whole when it is
 *  written, so a reader never sees half of one and needs no lock. */
export function readStore(input: { store: string; loc: Located; home: string }): OpenStore {
  const { slug } = input.loc.slug ? { slug: input.loc.slug } : storePath(input.store, input.loc.folder, input.home);
  const path = join(input.store, `${slug}.json`);
  let data: Json;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") data = {};
    else throw new ArtifactError(`${path} isn't valid JSON. Fix it first.`);
  }
  data.version = 1;
  data.folder = input.loc.folder;
  data.kind = input.loc.kind;
  data.name = input.loc.name;
  data.slug = slug;
  if (!("artifacts" in data)) data.artifacts = [];
  return { path, slug, data };
}

/** An artifact in its list, or the words that say it isn't there. */
export function findArtifact(store: OpenStore, ref: string): Json {
  const found = (store.data.artifacts ?? []).find((art: Json) => art.id === ref);
  if (!found) throw new ArtifactError(`No artifact ${pyRepr(ref)} in ${store.data.name}. \`collie artifact list\` shows them.`);
  return found;
}

/** The folder list that holds an artifact id in Collie's store. */
export function findAnywhere(store: string, ref: string): Located {
  for (const file of listFiles(store)) {
    let data: Json;
    try { data = JSON.parse(readFileSync(join(store, file), "utf8")); } catch { continue; }
    if ((data.artifacts ?? []).some((art: Json) => art.id === ref)) {
      return {
        folder: data.folder || file.slice(0, -5),
        kind: data.kind ?? "folder",
        name: data.name ?? "",
        slug: data.slug || file.slice(0, -5),
      };
    }
  }
  throw new ArtifactError(`No artifact ${pyRepr(ref)} on this machine. \`collie artifact list --all\` shows them.`);
}

/** A kept version's folder in Collie's store; null when it's gone. */
export function versionDir(files: string, id: string, version: number): string | null {
  const path = join(files, id, `v${version}`);
  return isDir(path) ? path : null;
}

export const versionKept = (files: string) => (id: string, version: number): boolean => versionDir(files, id, version) !== null;

/** Copies a version's files out to <out>/<id>-v<n>. The store is not changed. */
export function exportVersion(input: { files: string; art: Json; out?: string | null; cwd: string; home: string }): string {
  const src = versionDir(input.files, input.art.id, input.art.version);
  if (!src) throw new ArtifactError(`The files of ${input.art.id} v${input.art.version} are gone.`);
  const out = resolve(expandUser(input.out || input.cwd, input.home));
  const dst = join(out, `${input.art.id}-v${input.art.version}`);
  if (existsSync(dst)) throw new ArtifactError(`${dst} already exists; move it aside or pick another --out.`);
  mkdirSync(out, { recursive: true });
  cpSync(src, dst, {
    recursive: true,
    filter: (from) => {
      const name = basename(from);
      return name !== ".record.json" && name !== ".version";
    },
  });
  return dst;
}

/** The mod's own guide, as `collie artifact guide` prints it. */
export function guide(modDir: string): string {
  const path = join(modDir, "ARTIFACTS.md");
  try { return readFileSync(path, "utf8"); } catch { throw new ArtifactError(`${path} isn't there: the artifact mod isn't installed.`); }
}

