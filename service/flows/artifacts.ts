// `collie artifact <command>`: the commands that only read the store — a folder's artifacts, where
// they are listed, one artifact and its versions, a version's files copied out, the guide. The
// commands that write (publish, update, rm, convert, note, picture, pull, link, open, new, pack)
// still go to the mod's runtime adapter; the words here are the vendored command's, byte for byte.

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pyJson } from "../../kernel/launch-argv.ts";
import { ArtifactError, asVersion, NO_LINK, pad, publicOf, pyText, SHOW, stamp, type Json } from "../../kernel/artifacts.ts";
import {
  artifactsHome, exportVersion, findAnywhere, findArtifact, guide, listFiles, localMod, locate, newArtifact,
  readStore, removeArtifact, storePath, versionKept, writeStore,
} from "../../plugins/artifacts/store.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";

/** The commands the service answers itself: what only reads the store, and the writes that need no
 *  check by the Herdr app and no picture. */
const COMMANDS = new Set(["list", "where", "show", "export", "guide", "--version", "rm", "new", "link", "open"]);

/** Whether the service answers this command line; `open --from` is another machine's, so it isn't. */
export function serviceAnswers(args: string[]): boolean {
  const command = args[0] ?? "";
  if (!COMMANDS.has(command)) return false;
  return !(command === "open" && args.includes("--from"));
}

export type ArtifactOptions = {
  args: string[]; cwd: string; home: string; modDir: string;
  env?: Record<string, string | undefined>; run: RuntimeRunner;
};

type Parsed = { command: string; words: string[]; flags: Record<string, string | true> };

const VALUE_FLAGS = new Set(["--folder", "--version", "--out", "--from", "--beside", "--direction"]);

/** The command line as its command, its flags and its own words. */
export function parseArtifactArgs(args: string[]): Parsed {
  const flags: Record<string, string | true> = {};
  const words: string[] = [];
  const command = args[0] ?? "";
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    if (VALUE_FLAGS.has(arg)) flags[arg.slice(2)] = args[++i] ?? "";
    else flags[arg.slice(2)] = true;
  }
  return { command, words, flags };
}

/** The vendored command's answer: its stdout, or the error it would have printed. */
export async function artifactRead(input: ArtifactOptions): Promise<{ text: string }> {
  const { command, words, flags } = parseArtifactArgs(input.args);
  const json = flags.json === true;
  try {
    return { text: await answer(command, words, flags, json, input) };
  } catch (error) {
    if (!(error instanceof ArtifactError)) throw error;
    throw new Error(json ? pyJson({ error: error.message }) : `collie-artifact: ${error.message}`);
  }
}

async function answer(command: string, words: string[], flags: Record<string, string | true>, json: boolean, input: ArtifactOptions): Promise<string> {
  const root = artifactsHome({ env: input.env ?? {}, home: input.home, modDir: input.modDir });
  const out = (line: string): string => `${line}\n`;

  if (command === "--version") return out("1");
  if (command === "guide") return guide(root.modDir);

  if (command === "list") {
    if (flags.all === true) {
      const all: Json[] = [];
      for (const file of listFiles(root.store)) {
        let data: Json;
        try { data = JSON.parse(readFileSync(join(root.store, file), "utf8")); } catch { continue; }
        all.push(...(data.artifacts ?? []));
      }
      all.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      const payload = { artifacts: all.map(publicOf) };
      if (json) return out(pyJson(payload));
      return listText(payload.artifacts);
    }
    const loc = await locate({ path: typeof flags.folder === "string" ? flags.folder : null, cwd: input.cwd, home: input.home, run: input.run });
    const store = readStore({ store: root.store, loc, home: input.home });
    const payload = {
      folder: loc.folder, name: loc.name, store: store.path, slug: store.slug,
      artifacts: (store.data.artifacts ?? []).map(publicOf),
    };
    if (json) return out(pyJson(payload));
    return listText(payload.artifacts);
  }

  if (command === "where") {
    const loc = await locate({ path: typeof flags.folder === "string" ? flags.folder : null, cwd: input.cwd, home: input.home, run: input.run });
    const { slug, path } = storePath(root.store, loc.folder, input.home);
    return out(pyJson({ folder: loc.folder, kind: loc.kind, name: loc.name, store: path, slug, files: root.files, read: path }));
  }

  if (command === "show") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const loc = findAnywhere(root.store, ref);
    const store = readStore({ store: root.store, loc, home: input.home });
    const art = findArtifact(store, ref);
    if (json) return out(pyJson(publicOf(art)));
    const lines = [`${pyText(art.title)}  (${pyText(art.id)}, v${pyText(art.version)})`];
    for (const version of [...(art.versions ?? [])].reverse()) {
      lines.push(`  v${pyText(version.v)}  ${stamp(version.at)}  ${version.note ?? ""}`);
    }
    return `${lines.join("\n")}\n`;
  }

  if (command === "export") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const loc = findAnywhere(root.store, ref);
    const store = readStore({ store: root.store, loc, home: input.home });
    const asked = typeof flags.version === "string" && flags.version !== "" ? Number(flags.version) : null;
    const art = asVersion(findArtifact(store, ref), Number.isFinite(asked as number) ? asked : null, versionKept(root.files));
    const path = exportVersion({
      files: root.files, art, cwd: input.cwd, home: input.home,
      out: typeof flags.out === "string" ? flags.out : null,
    });
    if (json) return out(pyJson({ id: art.id, version: art.version, path }));
    return out(path);
  }

  if (command === "rm") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const loc = findAnywhere(root.store, ref);
    writeStore({ store: root.store, loc, home: input.home }, (store, touch) => {
      const art = findArtifact(store, ref);
      store.data.artifacts.splice(store.data.artifacts.indexOf(art), 1);
      touch();
    });
    removeArtifact({ files: root.files, app: root.app, id: ref });
    return json ? out(pyJson({ removed: ref })) : out(`Removed ${ref}.`);
  }

  if (command === "new") {
    const dir = words[0];
    if (!dir) throw new ArtifactError("a folder is needed");
    return out(newArtifact({ dir, home: input.home, app: root.app, custom: flags.custom === true }));
  }

  if (command === "link") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    // Known here, unless --from says the artifact is on another machine (that machine decides).
    if (typeof flags.from !== "string") findAnywhere(root.store, ref);
    // Collie has no web app of its own: there is never a link to give, and that is not a failure.
    if (json) return out(pyJson({ id: ref, link: null, note: NO_LINK }));
    return out(NO_LINK);
  }

  if (command === "open") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    findAnywhere(root.store, ref);
    const screen = await askScreen(ref, input);
    let window: string | null = null;
    let why: string | null = null;
    try {
      window = await openWindow(ref, flags, root, input);
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
    if (json) {
      return out(pyJson({ id: ref, link: null, screen, window, ...(why ? { error: why } : {}) }));
    }
    const lines: string[] = [];
    if (screen) lines.push("Asked the person's screen to show it: the web app opens it on the page they use, if one is open.");
    if (window) lines.push(`Opened ${window} in the window here.`);
    else if (why) lines.push(`The window here couldn't open it: ${why}`);
    lines.push(NO_LINK);
    return `${lines.join("\n")}\n`;
  }

  throw new ArtifactError(`unknown command: ${command}`);
}

/** Asks the web app's page the person uses to open it: the label herdr.show on this agent's own
 *  terminal. True once asked (whether a page is on screen to show it, only the serving machine knows). */
async function askScreen(id: string, input: ArtifactOptions): Promise<boolean> {
  const me = process.env.HC_TERMINAL_ID;
  if (!me || !Bun.which("hc")) return false;
  const ask = { id: randomBytes(4).toString("hex"), at: Date.now(), artifact: id };
  try {
    await input.run("hc", ["label", me, `${SHOW}=${pyJson(ask, { compact: true })}`]);
    return true;
  } catch {
    return false;
  }
}

/** Opens it in the Herdr window here, beside a pane or in a new tab: the mod's name, or null (no
 *  window here). Fails when the window refuses it. */
async function openWindow(
  ref: string, flags: Record<string, string | true>, root: ReturnType<typeof artifactsHome>, input: ArtifactOptions,
): Promise<string | null> {
  if (!Bun.which("herdr-app")) return null;
  const mod = localMod({ root, id: ref, version: null });
  const args = flags.tab === true
    ? ["do", "tab.new", "--mod", mod]
    : ["do", "pane.split", "--direction", typeof flags.direction === "string" ? flags.direction : "right", "--mod", mod,
      ...(typeof flags.beside === "string" ? ["--pane", flags.beside] : [])];
  try {
    await input.run("herdr-app", args);
  } catch (error) {
    throw new ArtifactError(error instanceof Error ? error.message : String(error));
  }
  return mod;
}

const listText = (artifacts: Json[]): string => {
  const lines = artifacts.length ? [] : ["No artifacts."];
  for (const art of artifacts) lines.push(`${pad(pyText(art.id), 32)} v${pad(pyText(art.version), 3)} ${pyText(art.title)}`);
  return `${lines.join("\n")}\n`;
};
