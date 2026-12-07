// What an artifact is, as words and numbers: the store's slug, a record as the outside sees it, a
// version as it is asked for, and the shape of what a mod folder may hold. Pure; the store is IO.

export type Json = Record<string, any>;

/** A kept version's folder in the store: the last KEEP of an artifact's versions stay. */
export const KEEP = 20;
export const MAX_FILES = 200;
export const MAX_BYTES = 4 * 1024 * 1024;
/** What a mod folder may hold: code, text and pictures. No binaries, no node_modules. */
export const ALLOWED = new Set([".js", ".mjs", ".json", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".md", ".txt", ".csv", ".ttf", ".otf"]);
export const SKIP = new Set(["jsconfig.json", "gpui-kit.d.ts", "herdr.d.ts", "artifact.js", "artifact-main.js", "artifact-markup.js", ".version"]);

const PUBLIC = ["id", "title", "version", "folder", "publisher", "task", "at", "created", "versions", "files"] as const;

/** What the CLI tells the outside about an artifact (the record itself keeps more). */
export function publicOf(art: Json): Json {
  const out: Json = {};
  for (const key of PUBLIC) out[key] = art[key] ?? null;
  return out;
}

export class ArtifactError extends Error {}

/** A folder's slug in Collie's store (the same rule as herdr-task). */
export function slugOf(folder: string, home: string): string {
  const under = folder === home || folder.startsWith(`${home}/`);
  const rel = under ? relativeTo(folder, home) : folder;
  const body = rel === "." ? "home" : trimSlashes(rel);
  const slug = body.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "root";
}

const relativeTo = (folder: string, home: string): string => {
  if (folder === home) return ".";
  const rest = folder.slice(home.length + 1);
  return rest === "" ? "." : rest;
};
const trimSlashes = (path: string): string => path.replace(/^\/+/, "").replace(/\/+$/, "");

/** The record as version v shows it (v null: the latest). `kept` says whether that version's files
 *  are still in the store: an older version that has been pruned can't be looked at. */
export function asVersion(art: Json, v: number | null | undefined, kept: (id: string, version: number) => boolean): Json {
  if (!v || v === art.version) return { ...art, latest: art.version };
  const listed = (art.versions ?? []).some((entry: Json) => entry.v === v);
  if (!listed || !kept(art.id, v)) {
    throw new ArtifactError(`v${v} of ${art.id} isn't kept (only the last ${KEEP} versions are). \`collie artifact show ${art.id}\` lists them.`);
  }
  return { ...art, version: v, latest: art.version, files: null };
}

/** `None`, the way the vendored command prints a missing field. */
export const pyText = (value: unknown): string => (value === null || value === undefined ? "None" : String(value));

/** Python's `{value!r}` for the ids and names a message quotes. */
export function pyRepr(value: string): string {
  if (!/['\\]/.test(value) && !/[\n\r\t]/.test(value)) return `'${value}'`;
  return JSON.stringify(value);
}

/** A version's time as the vendored command prints it: %Y-%m-%d %H:%M, this machine's own time. */
export function stamp(at: number): string {
  const date = new Date(at);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** `f"{text:<width}"`. */
export const pad = (text: string, width: number): string => (text.length >= width ? text : text + " ".repeat(width - text.length));
