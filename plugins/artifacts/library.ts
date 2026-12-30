// Collie's artifact library on disk: where a folder's artifacts are listed, where a version's files
// are kept, and what a read of them returns. IO only; the words are the kernel's.

import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  ALLOWED, ArtifactError, asVersion, EXAMPLE, helperJs, isRecipe, MAX_BYTES, MAX_FILES, publicOf,
  RECIPE_MAIN, SKIP, slugOf, STARTER, versionMod, WRAPPER, type Json,
} from "../../kernel/artifacts.ts";
import { jsonText, quoted } from "../../kernel/format.ts";
import { recipeProblems, review } from "../../kernel/artifact-spec.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";
import { readList, storeFiles, type StoreRoot } from "../task/store.ts";

export type ArtifactsHome = {
  home: string;
  /** The artifact library this CLI reads and writes: $COLLIE_ARTIFACTS_HOME, else ~/.local/share/collie/artifacts. */
  library: string;
  files: string;
  /** The Herdr app's own folder: $HERDR_APP_HOME, else ~/.config/herdr-app. */
  app: string;
  /** The mod folder's own files (its guide, its Mark up, its recipe view). */
  modDir: string;
  /** The database the lists live in. */
  db: Database;
};

/** Where a machine's artifact library is: $COLLIE_ARTIFACTS_HOME, else ~/.local/share/collie/artifacts. */
export function artifactsLibrary(env: Record<string, string | undefined>, home: string): string {
  const asked = env.COLLIE_ARTIFACTS_HOME;
  return asked ? resolve(expandUser(asked, home)) : join(home, ".local", "share", "collie", "artifacts");
}

export function artifactsHome(input: { env: Record<string, string | undefined>; home: string; modDir: string; db: Database }): ArtifactsHome {
  const library = artifactsLibrary(input.env, input.home);
  const app = input.env.HERDR_APP_HOME || join(input.home, ".config", "herdr-app");
  return { home: input.home, library, files: join(library, "files"), app, modDir: input.modDir, db: input.db };
}

export function expandUser(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

export type Located = { folder: string; kind: string; name: string; slug?: string };

/** Where a folder's artifacts live: a repo's main worktree, or the folder itself. */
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

const isFile = (path: string): boolean => {
  try { return statSync(path).isFile(); } catch { return false; }
};

/** A path with its symlinks resolved; one that cannot be resolved stays as it is. */
const real = (path: string): string => {
  try { return realpathSync(path); } catch { return resolve(path); }
};

/** A path with its symlinks resolved when it exists; one that cannot be resolved stays as it is. */
const canonical = (path: string): string => {
  try { return realpathSync(path); } catch { return path; }
};

/** What an artifact is filtered by, as columns. The artifact itself is the row's `data`. */
function artifactOf(row: Record<string, any>): Json {
  return JSON.parse(row.data);
}

function rowOf(art: Json): (string | number | null)[] {
  return [art.task === undefined ? null : art.task];
}

/** A folder's slug in one artifact library: a slug another folder in that library already holds gets a
 *  short hash. */
export function libraryPath(db: Database, library: string, folder: string, home: string): { slug: string } {
  const realPath = canonical(folder);
  let slug = slugOf(realPath, canonical(home));
  const held = db.query("SELECT folder FROM artifacts WHERE library = ? AND slug = ? LIMIT 1").get(library, slug) as { folder: string } | null;
  if (held && held.folder !== realPath) slug = `${slug}-${createHash("sha1").update(realPath).digest("hex").slice(0, 6)}`;
  return { slug };
}

export type OpenLibrary = { slug: string; data: Json };

/** One folder's artifacts as the library holds them, in the order its list has them. */
export function readLibrary(input: { db: Database; library: string; loc: Located; home: string }): OpenLibrary {
  const slug = input.loc.slug ?? libraryPath(input.db, input.library, input.loc.folder, input.home).slug;
  return {
    slug,
    data: {
      version: 1, folder: input.loc.folder, kind: input.loc.kind, name: input.loc.name, slug,
      artifacts: folderArtifacts(input.db, input.library, input.loc.folder),
    },
  };
}

/** One folder's artifacts in one library, in the order its list has them (newest first). */
export function folderArtifacts(db: Database, library: string, folder: string): Json[] {
  const rows = db.query("SELECT * FROM artifacts WHERE library = ? AND folder = ? ORDER BY position").all(library, canonical(folder)) as Record<string, any>[];
  return rows.map(artifactOf);
}

/** Every artifact in one library, list by list (a list by its slug), in the order each list has them. */
export function everyArtifact(db: Database, library: string): Json[] {
  return (db.query("SELECT * FROM artifacts WHERE library = ? ORDER BY slug, position").all(library) as Record<string, any>[]).map(artifactOf);
}

/** An artifact in its list, or the words that say it isn't there. */
export function findArtifact(library: OpenLibrary, ref: string): Json {
  const found = (library.data.artifacts ?? []).find((art: Json) => art.id === ref);
  if (!found) throw new ArtifactError(`No artifact ${quoted(ref)} in ${library.data.name}. \`collie artifact list\` shows them.`);
  return found;
}

/** The folder list that holds an artifact id in Collie's artifact library. */
export function findAnywhere(db: Database, library: string, ref: string): Located {
  const row = db.query("SELECT folder, slug FROM artifacts WHERE library = ? AND id = ? ORDER BY folder LIMIT 1").get(library, ref) as { folder: string; slug: string } | null;
  if (!row) throw new ArtifactError(`No artifact ${quoted(ref)} on this machine. \`collie artifact list --all\` shows them.`);
  return { folder: row.folder, kind: "folder", name: basename(row.folder) || "/", slug: row.slug };
}

/** A kept version's folder in Collie's artifact library; null when it's gone. */
export function versionDir(files: string, id: string, version: number): string | null {
  const path = join(files, id, `v${version}`);
  return isDir(path) ? path : null;
}

export const versionKept = (files: string) => (id: string, version: number): boolean => versionDir(files, id, version) !== null;


/** The mod's own guide, as `collie artifact guide` prints it. */
export function guide(modDir: string): string {
  const path = join(modDir, "ARTIFACTS.md");
  try { return readFileSync(path, "utf8"); } catch { throw new ArtifactError(`${path} isn't there: the artifact mod isn't installed.`); }
}

/** A command's bytes and its exit code, without blocking the service while it runs. */
export async function spawn(file: string, args: string[], options: {
  env?: Record<string, string | undefined>; stdin?: Uint8Array; timeoutMs?: number;
} = {}): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const child = Bun.spawn([file, ...args], {
    stdout: "pipe", stderr: "pipe", stdin: options.stdin ?? "ignore",
    env: { ...process.env, ...(options.env ?? {}) },
  });
  const outReader = child.stdout.getReader();
  const errReader = child.stderr.getReader();
  const readAll = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Buffer> => {
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const completed = Promise.all([readAll(outReader), readAll(errReader), child.exited]);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        void outReader.cancel().catch(() => {});
        void errReader.cancel().catch(() => {});
        reject(new Error(`command ${file} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
    const [out, err, code] = await Promise.race([completed, timeout]);
    return { code: code ?? 1, stdout: out, stderr: err };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- writing the library ------------------------------------------------------------------------

/** One folder's list in one library, replaced whole in one transaction. */
export function writeArtifacts(db: Database, library: string, folder: string, slug: string, artifacts: Json[]): void {
  const realFolder = canonical(folder);
  db.transaction(() => {
    db.run("DELETE FROM artifacts WHERE library = ? AND folder = ?", library, realFolder);
    const insert = db.query("INSERT INTO artifacts (library, folder, id, slug, position, task, data) VALUES (?, ?, ?, ?, ?, ?, ?)");
    artifacts.forEach((art, position) => insert.run(library, realFolder, art.id, slug, position, ...rowOf(art), JSON.stringify({ ...art, folder: realFolder })));
  })();
}

/** One folder's artifacts for a read-modify-write; `body` marks the list dirty by calling `touch()`.
 *  The save writes what this read saw: one that is no longer current is refused instead of
 *  dropping someone else's change. */
export async function writeLibrary<T>(
  input: { db: Database; library: string; loc: Located; home: string }, body: (library: OpenLibrary, touch: () => void) => T | Promise<T>,
): Promise<T> {
  const slug = input.loc.slug ?? libraryPath(input.db, input.library, input.loc.folder, input.home).slug;
  const located = { ...input, loc: { ...input.loc, slug } };
  const library = readLibrary(located);
  const seen = JSON.stringify(library.data.artifacts ?? []);
  let dirty = false;
  const result = await body(library, () => { dirty = true; });
  if (dirty) {
    input.db.transaction(() => {
      if (JSON.stringify(readLibrary(located).data.artifacts ?? []) !== seen) {
        throw new Error(`the artifact list ${input.library} ${slug} changed while it was held`);
      }
      writeArtifacts(input.db, input.library, input.loc.folder, slug, (library.data.artifacts ?? []) as Json[]);
    })();
  }
  return result;
}

/** A kept version's kind from its files: "recipe" or "custom" (null when they're gone). */
export function versionKind(files: string, id: string, version: number): string | null {
  const dir = versionDir(files, id, version);
  if (!dir) return null;
  return existsSync(join(dir, "recipe.json")) && !existsSync(join(dir, "main.js")) ? "recipe" : "custom";
}

/** Removes installed older versions no longer kept (the last KEEP are). */
export function pruneVersions(app: string, art: Json, base?: string): void {
  const mods = join(app, "mods");
  const prefix = `${base ?? `art-${art.id}`}--v`;
  const kept = new Set((art.versions ?? []).map((version: Json) => String(version.v)));
  let names: string[];
  try { names = readdirSync(mods); } catch { return; }
  for (const name of names) {
    if (name.startsWith(prefix) && !kept.has(name.slice(prefix.length))) rmSync(join(mods, name), { recursive: true, force: true });
  }
}

/** An artifact and its installed mod, gone. */
export function removeArtifact(input: { files: string; app: string; id: string }): void {
  rmSync(join(input.files, input.id), { recursive: true, force: true });
  rmSync(join(input.app, "mods", `art-${input.id}`), { recursive: true, force: true });
  pruneVersions(input.app, { id: input.id, versions: [] });
}

// ---- the files of a mod folder ----------------------------------------------------------------

/** The files of a mod folder to keep, relative paths. Fails on anything a mod can't hold. */
export function gather(source: string, home: string, cwd = process.cwd()): { src: string; files: string[] } {
  const asked = expandUser(source, home);
  let src = real(isAbsolute(asked) ? asked : resolve(cwd, asked));
  if (isFile(src) && basename(src) === "main.js") src = dirname(src);
  if (!isFile(join(src, "main.js")) && !isFile(join(src, "recipe.json"))) {
    throw new ArtifactError(`${src} has no recipe.json (or main.js). An artifact is a folder with a recipe.json (\`collie artifact new <dir>\` makes one).`);
  }
  const out: string[] = [];
  let size = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && entry.name !== "node_modules") walk(full);
        continue;
      }
      const name = entry.name;
      if (name.startsWith(".") || SKIP.has(name) || name.endsWith(".error")) continue;
      if (!ALLOWED.has(extname(name).toLowerCase())) {
        throw new ArtifactError(`${relative(src, full)}: an artifact holds only .js, .json, .svg, pictures, fonts and text.`);
      }
      size += statSync(full).size;
      out.push(relative(src, full));
    }
  };
  walk(src);
  if (out.length > MAX_FILES || size > MAX_BYTES) {
    throw new ArtifactError(`Too big: ${out.length} files, ${Math.floor(size / 1024)} KB (at most ${MAX_FILES} files, ${MAX_BYTES / 1048576} MB).`);
  }
  return { src, files: out.sort() };
}

export function copyFiles(src: string, files: string[], dst: string): void {
  for (const rel of files) {
    mkdirSync(dirname(join(dst, rel)), { recursive: true });
    copyFileSync(join(src, rel), join(dst, rel));
  }
}

/** The shared recipe view in an installed (or checked) recipe artifact: main.js draws recipe.json natively. */
export function recipeParts(dst: string, modDir: string): void {
  copyFileSync(join(modDir, "recipe-view.js"), join(dst, "recipe-view.js"));
  copyFileSync(join(modDir, "core", "recipe.js"), join(dst, "recipe.js"));
  // The recipe view is guarded like every other mod view; its log module and core travel with it.
  for (const [from, to] of [["lib/log.js", "lib/log.js"], ["core/log.js", "core/log.js"]] as const) {
    if (!existsSync(join(modDir, from))) continue;
    mkdirSync(dirname(join(dst, to)), { recursive: true });
    copyFileSync(join(modDir, from), join(dst, to));
  }
  // the recipe as a module the view imports at once (a check then draws every block, not an empty panel)
  const data = readFileSync(join(dst, "recipe.json"), "utf8");
  writeFileSync(join(dst, "recipe-data.js"), `// Written by collie-artifact from recipe.json.\nexport default ${data.trim()};\n`);
  writeFileSync(join(dst, "main.js"), RECIPE_MAIN);
}

/** Lays Mark up over an installed artifact: its main.js becomes artifact-main.js under a
 *  wrapper. Without the markup template (an old copy on another machine) it stays as it is. */
export function wrapMarkup(dst: string, modDir: string): void {
  const markup = join(modDir, "markup.js");
  if (!isFile(markup)) return;
  renameSync(join(dst, "main.js"), join(dst, "artifact-main.js"));
  copyFileSync(markup, join(dst, "artifact-markup.js"));
  writeFileSync(join(dst, "main.js"), WRAPPER);
}

/** Which Mark up this app carries: a newer one reinstalls an artifact on the next open. */
export function markupHash(modDir: string): string {
  try {
    return createHash("sha1").update(readFileSync(join(modDir, "markup.js"))).digest("hex").slice(0, 12);
  } catch {
    return "";
  }
}

/** Whether the installed mod is this version with this app's Mark up. */
export function current(input: { app: string; modDir: string; mod: string; version: number }): boolean {
  let got: string[];
  try {
    got = readFileSync(join(input.app, "mods", input.mod, ".version"), "utf8").split(/\s+/).filter(Boolean);
  } catch {
    return false;
  }
  const hash = markupHash(input.modDir);
  const wanted = String(input.version);
  return hash ? (got.length === 2 && got[0] === wanted && got[1] === hash) : got[0] === wanted;
}

/** Installs files as the Herdr app's mod `mod`, replacing the old one in one move. */
export function writeMod(input: {
  src: string; files: string[]; art: Json; mod: string; agent?: string | null; machine?: string | null;
  app: string; modDir: string;
}): string | null {
  const mods = join(input.app, "mods");
  if (!isDir(mods)) return null;
  const temporary = join(mods, `.${input.mod}.new-${randomBytes(3).toString("hex")}`);
  copyFiles(input.src, input.files, temporary);
  if (isRecipe(input.files)) recipeParts(temporary, input.modDir);
  wrapMarkup(temporary, input.modDir);
  let meta: Json = {};
  try { meta = JSON.parse(readFileSync(join(temporary, "mod.json"), "utf8")); } catch { meta = {}; }
  meta.place = "none";
  writeFileSync(join(temporary, "mod.json"), JSON.stringify(meta, null, 2));
  writeFileSync(join(temporary, "artifact.js"), helperJs({
    art: input.art, mod: input.mod, agent: input.agent ?? null, machine: input.machine ?? null, custom: !isRecipe(input.files),
  }));
  const hash = isFile(join(temporary, "artifact-markup.js")) ? markupHash(input.modDir) : "";
  writeFileSync(join(temporary, ".version"), `${`${input.art.version} ${hash}`.trim()}\n`);
  const dst = join(mods, input.mod);
  let old: string | null = null;
  if (existsSync(dst)) {
    old = join(mods, `.${input.mod}.old-${randomBytes(3).toString("hex")}`);
    renameSync(dst, old);
  }
  renameSync(temporary, dst);
  if (old) rmSync(old, { recursive: true, force: true });
  return dst;
}

/** This machine's artifact as this app's mod art-<id> (an older version as art-<id>--v<n>),
 *  written if it isn't there yet (or was installed before this app's Mark up). */
export function localMod(input: { root: ArtifactsHome; id: string; version?: number | null }): string {
  const loc = findAnywhere(input.root.db, input.root.library, input.id);
  const library = readLibrary({ db: input.root.db, library: input.root.library, loc, home: input.root.home });
  const art = asVersion(findArtifact(library, input.id), input.version ?? null, versionKept(input.root.files));
  const mod = art.version === art.latest ? `art-${input.id}` : versionMod(`art-${input.id}`, art.version);
  if (!current({ app: input.root.app, modDir: input.root.modDir, mod, version: art.version })) {
    const dir = versionDir(input.root.files, art.id, art.version);
    if (!dir) throw new ArtifactError(`The files of ${art.id} v${art.version} are gone.`);
    const files = (art.files as string[] | null) ?? gather(dir, input.root.home).files;
    writeMod({
      src: dir, files, art, mod, agent: art.publisher ?? null, app: input.root.app, modDir: input.root.modDir,
    });
  }
  return mod;
}

/** What `new` writes into a folder: a starting recipe.json, or a custom panel and its jsconfig. */
export function newArtifact(input: { dir: string; home: string; app: string; custom: boolean; cwd?: string }): string {
  const asked = expandUser(input.dir, input.home);
  const dir = real(isAbsolute(asked) ? asked : resolve(input.cwd ?? process.cwd(), asked));
  const name = input.custom ? "main.js" : "recipe.json";
  if (existsSync(join(dir, name))) throw new ArtifactError(`${dir}/${name} exists already.`);
  mkdirSync(dir, { recursive: true });
  if (!input.custom) {
    writeFileSync(join(dir, name), `${JSON.stringify(STARTER, null, 1)}\n`);
    return `Wrote ${dir}/recipe.json. Put your blocks (and pictures beside it) in, then: collie artifact publish ${input.dir} --title "..."`;
  }
  writeFileSync(join(dir, name), EXAMPLE);
  // So editors know the herdr and gpui-kit modules while the agent writes it.
  writeFileSync(join(dir, "jsconfig.json"), JSON.stringify({
    compilerOptions: {
      checkJs: true,
      paths: { "gpui-kit": [join(input.app, "gpui-kit.d.ts")], herdr: [join(input.app, "herdr.d.ts")] },
    },
  }, null, 2));
  return `Wrote ${dir}/main.js, a custom panel only the window runs (the web shows a picture of it). Edit it, then: `
    + `collie artifact publish ${input.dir} --title "..." --custom`;
}

// ---- the check by the Herdr app ----------------------------------------------------------------

// The check sees the artifact in light and in dark: a staged copy's `herdr` imports go through this
// shim, whose theme() is a light (or dark) preset from themes(). Plain `herdr-app check`, nothing
// else: no second app, no other home.
const SHIM = `export * from "herdr";
import * as H from "herdr";
const LIGHT = %s;
const all = H.themes();
const pick = all.find((t) => t.light === LIGHT && t.name === (LIGHT ? "paper" : "graphite")) ?? all.find((t) => t.light === LIGHT);
export function theme() { return pick?.colors ?? H.theme(); }
export function settings() { return { ...H.settings(), dark: !LIGHT }; }
`;
const SHIM_NAME = ".herdr-check-theme.js";
const IMPORT = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])herdr\2/g;

/** Points every .js file's `herdr` import at the shim for `light` (true / false). */
export function stageTheme(stage: string, light: boolean): void {
  writeFileSync(join(stage, SHIM_NAME), SHIM.replace("%s", light ? "true" : "false"));
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs)$/.test(entry.name) || entry.name === SHIM_NAME) continue;
      let rel = relative(dir, join(stage, SHIM_NAME));
      if (!rel.startsWith(".")) rel = `./${rel}`;
      const text = readFileSync(full, "utf8");
      const next = text.replace(IMPORT, (_match, head: string, quote: string) => `${head}${quote}${rel}${quote}`);
      if (next !== text) writeFileSync(full, next);
    }
  };
  walk(stage);
}

/** herdr-app check on a staged copy (with its artifact.js), in light and in dark.
 *  Returns the error text (or null) and the warnings the built UI earned. */
export async function checkArtifact(input: {
  src: string; files: string[]; art: Json; modDir: string; env?: Record<string, string | undefined>;
}): Promise<{ error: string | null; warnings: string[] }> {
  // The check runs the Herdr app the caller would run: its PATH decides which one that is.
  const env = { ...process.env, ...(input.env ?? {}) };
  if (isRecipe(input.files)) {
    let recipe: unknown;
    try {
      recipe = JSON.parse(readFileSync(join(input.src, "recipe.json"), "utf8"));
    } catch (error) {
      return { error: `recipe.json isn't valid JSON: ${error instanceof Error ? error.message : String(error)}`, warnings: [] };
    }
    const bad = recipeProblems(recipe, input.files);
    if (bad.length) return { error: bad.slice(0, 20).join("\n"), warnings: [] };
  }
  if (!Bun.which("herdr-app", { PATH: env.PATH })) return { error: null, warnings: [] };
  const specs: { dark?: string; light?: string } = {};
  const base = mkdtempSync(join(tmpdir(), "collie-artifact-"));
  try {
    for (const look of ["dark", "light"] as const) {
      const stage = join(base, look, `art-${input.art.id}`);
      copyFiles(input.src, input.files, stage);
      if (isRecipe(input.files)) recipeParts(stage, input.modDir);
      writeFileSync(join(stage, "artifact.js"), helperJs({ art: input.art, mod: `art-${input.art.id}`, agent: null }));
      if (look === "light") stageTheme(stage, true);
      const result = await spawn("herdr-app", ["check", stage, "--print-spec"], { env });
      if (result.code !== 0) {
        const raw = result.stderr.toString().trim() || result.stdout.toString().trim() || "herdr-app check failed";
        const text = raw.split("\n")
          .map((line) => line.replaceAll(`${stage}/`, "").replaceAll(SHIM_NAME, "herdr"))
          .filter((line) => !line.startsWith("check failed:"))
          .join("\n").trim();
        return { error: look === "light" ? `In ${look}: ${text}` : text, warnings: [] };
      }
      specs[look] = result.stdout.toString();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  try {
    return { error: null, warnings: review(specs) };
  } catch {
    // a spec this version can't read: the load check above still stands
    return { error: null, warnings: [] };
  }
}

// ---- who is publishing ------------------------------------------------------------------------

/** A task key ("dev-shop#4") as its canonical ref ("SHOP-4"), using Collie's current store. */
export function taskRef(key: string | null | undefined, root: StoreRoot): string | null {
  if (!key || !key.includes("#")) return null;
  const at = key.lastIndexOf("#");
  const slug = key.slice(0, at);
  const number = key.slice(at + 1);
  if (!/^\d+$/.test(number)) return null;
  const prefix = readList(root, slug)?.prefix;
  return prefix ? `${prefix}-${number}` : null;
}

/** This terminal's address and its task: the herdr.task label the terminal carries (`hc get`;
 *  `hc ls` lists no labels), else the task's own HERDR_BROWSER_TASK. */
export async function me(env: Record<string, string | undefined>, root: StoreRoot): Promise<{ terminal: string | null; task: string | null }> {
  const terminal = env.HC_TERMINAL_ID || null;
  let key: string | null = null;
  if (terminal) {
    let row: any = {};
    try {
      const result = await spawn("hc", ["get", terminal, "--json"], { env });
      if (result.code === 0) row = JSON.parse(result.stdout.toString() || "{}");
    } catch {
      row = {};
    }
    const labels = row && typeof row === "object" && !Array.isArray(row) ? (row.labels ?? {}) : {};
    key = labels["herdr.task"] ?? null;
  }
  key = key || env.HERDR_BROWSER_TASK || null;
  return { terminal, task: taskRef(key, root) };
}

/** Copies another machine's artifact into this window's app as art-<machine>-<id> (an older
 *  version as art-<machine>-<id>--v<n>), unless it's already there. Returns the mod name. */
export async function pullFrom(input: {
  root: ArtifactsHome; id: string; machine: string; version?: number | null; env?: Record<string, string | undefined>;
}): Promise<string> {
  const base = `art-${input.machine.replace(/[^A-Za-z0-9_-]+/g, "-")}-${input.id}`;
  const dir = mkdtempSync(join(tmpdir(), "collie-artifact-"));
  try {
    const fetched = await spawn("hc", ["exec", "--on", input.machine, "--", "sh", "-c",
      'exec "$HOME/.local/bin/collie" artifact _pack "$@"', "x", input.id,
      ...(input.version ? ["--version", String(input.version)] : [])], { env: input.env });
    if (fetched.code !== 0) {
      throw new ArtifactError(`Couldn't fetch ${input.id} from ${input.machine}: `
        + `${fetched.stderr.toString().trim() || "collie-artifact missing there?"}`);
    }
    const unpacked = await spawn("tar", ["-C", dir, "-xf", "-"], { stdin: new Uint8Array(fetched.stdout) });
    if (unpacked.code !== 0) throw new ArtifactError(`Couldn't unpack ${input.id} from ${input.machine}.`);
    const art = JSON.parse(readFileSync(join(dir, ".record.json"), "utf8")) as Json;
    const latest = art.latest || art.version;
    const mod = art.version === latest ? base : versionMod(base, art.version);
    if (current({ app: input.root.app, modDir: input.root.modDir, mod, version: art.version })) return mod;
    const { files } = gather(dir, input.root.home);
    writeMod({
      src: dir, files, art, mod, agent: art.publisher ? `${input.machine}/${art.publisher}` : null,
      machine: input.machine, app: input.root.app, modDir: input.root.modDir,
    });
    return mod;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A version's files (default: the current one) as a tar, with its record (for pull). */
export async function packVersion(input: { root: ArtifactsHome; art: Json }): Promise<Buffer> {
  const dir = versionDir(input.root.files, input.art.id, input.art.version);
  if (!dir) throw new ArtifactError(`The files of ${input.art.id} v${input.art.version} are gone.`);
  writeFileSync(join(dir, ".record.json"), jsonText({ ...publicOf(input.art), latest: input.art.latest }));
  const tar = await spawn("tar", ["-C", dir, "-cf", "-", "."]);
  if (tar.code !== 0) throw new ArtifactError(tar.stderr.toString().trim() || "couldn't pack it");
  return tar.stdout;
}

// ---- the person's notes on an artifact -----------------------------------------------------------

/** The notes folder, as a path a remote machine can write: relative to HOME when it is under it. */
export function notesRel(root: ArtifactsHome): string {
  const notes = real(join(root.library, "notes"));
  return notes.startsWith(`${root.home}/`) ? relative(root.home, notes) : notes;
}

/** A day later they go. */
export function pruneNotes(dir: string, now: number): void {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs < now - 86_400_000) rmSync(path, { force: true });
    } catch { /* already gone */ }
  }
}

/** The artifact's panel cut from a window shot (logical px rects), the spot outlined (area null:
 *  just the panel). The shot is at the window's physical size: its scale is the shot's width over
 *  the window's (window.json), snapped to a quarter. */
export async function cropShot(input: {
  shot: string; panel: number[]; area: number[] | null; out: string; app: string; env?: Record<string, string | undefined>;
}): Promise<boolean> {
  const identified = await spawn("magick", ["identify", "-format", "%w", input.shot], { env: input.env });
  let scale: number;
  try {
    const shotWidth = Number.parseInt(identified.stdout.toString().trim(), 10);
    const windowWidth = Number.parseFloat(String(JSON.parse(readFileSync(join(input.app, "window.json"), "utf8")).bounds[2]));
    scale = Math.max(1, Math.round((shotWidth / windowWidth) * 4) / 4);
    if (!Number.isFinite(scale)) return false;
  } catch {
    return false;
  }
  const [px, py, pw, ph] = input.panel.map((value) => Math.round(value * scale));
  if (!input.area) {
    const cropped = await spawn("magick", [input.shot, "-crop", `${pw}x${ph}+${px}+${py}`, "+repage", "-resize", "1600x1600>", input.out], { env: input.env });
    return cropped.code === 0 && isFile(input.out);
  }
  const [ax, ay, aw, ah] = input.area.map((value, at) => (value - (at < 2 ? input.panel[at] : 0)) * scale);
  const draw = aw < 8 * scale && ah < 8 * scale
    ? `circle ${(ax + aw / 2).toFixed(0)},${(ay + ah / 2).toFixed(0)} ${(ax + aw / 2 + 14 * scale).toFixed(0)},${(ay + ah / 2).toFixed(0)}`
    : `rectangle ${ax.toFixed(0)},${ay.toFixed(0)} ${(ax + aw).toFixed(0)},${(ay + ah).toFixed(0)}`;
  const marked = await spawn("magick", [input.shot, "-crop", `${pw}x${ph}+${px}+${py}`, "+repage", "-fill", "none", "-stroke", "#2f81f7",
    "-strokewidth", String(Math.max(2, Math.round(2 * scale))), "-draw", draw, input.out], { env: input.env });
  return marked.code === 0 && isFile(input.out);
}

/** The live terminals on this machine. */
export async function liveTerminals(env?: Record<string, string | undefined>): Promise<Set<string>> {
  const listed = await spawn("hc", ["ls", "--json"], { env });
  let data: any;
  try {
    data = JSON.parse(listed.stdout.toString());
  } catch {
    return new Set();
  }
  const rows = Array.isArray(data) ? data : (data?.terminals ?? []);
  return new Set(rows.filter((row: Json) => (row.state ?? "live") === "live").map((row: Json) => String(row.address)));
}

/** The live driver of a task's canonical ref in this folder, or null. */
export function taskWorker(input: { task?: string | null; folder: string; live: Set<string>; root: StoreRoot }): string | null {
  if (!input.task) return null;
  for (const data of storeFiles(input.root)) {
    if (data.folder !== input.folder) continue;
    const prefix = data.prefix;
    const task = (data.tasks ?? []).find((row: Json) => prefix && row.id !== null && row.id !== undefined && `${prefix}-${row.id}` === input.task);
    for (const agent of [...((task ?? {}).agents ?? [])].reverse()) {
      if ([null, undefined, "driver", "worker"].includes(agent.role) && input.live.has(String(agent.address))) return String(agent.address);
    }
  }
  return null;
}

/** A bound artifact goes to its live task driver; an unbound one goes to its live publisher. */
export async function keeper(input: {
  art: Json; folder: string; root: ArtifactsHome; env?: Record<string, string | undefined>;
  taskRoot: StoreRoot;
}): Promise<{ to: string; why: string }> {
  const live = await liveTerminals(input.env);
  const worker = taskWorker({ task: input.art.task, folder: input.folder, live, root: input.taskRoot });
  if (worker) return { to: worker, why: `works on ${input.art.task}` };
  if (!input.art.task && live.has(String(input.art.publisher))) return { to: String(input.art.publisher), why: "made it" };
  throw new ArtifactError("The agent that made this artifact has ended"
    + (input.art.task ? `, and ${input.art.task} has no driver running` : "") + ".");
}

/** Draws an artifact once with the Herdr app and returns what it shows (null when it doesn't draw). */
export async function drawSpec(input: {
  src: string; files: string[]; art: Json; env?: Record<string, string | undefined>;
}): Promise<string | null> {
  const base = mkdtempSync(join(tmpdir(), "collie-artifact-convert-"));
  try {
    const stage = join(base, `art-${input.art.id}`);
    copyFiles(input.src, input.files, stage);
    writeFileSync(join(stage, "artifact.js"), helperJs({ art: input.art, mod: `art-${input.art.id}`, agent: null }));
    const drawn = await spawn("herdr-app", ["check", stage, "--print-spec"], { env: input.env });
    return drawn.code === 0 ? drawn.stdout.toString() : null;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
