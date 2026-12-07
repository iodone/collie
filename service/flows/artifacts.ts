// `collie artifact <command>`: the commands that only read the store — a folder's artifacts, where
// they are listed, one artifact and its versions, a version's files copied out, the guide. The
// commands that write (publish, update, rm, convert, note, picture, pull, link, open, new, pack)
// still go to the mod's runtime adapter; the words here are the vendored command's, byte for byte.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pyJson } from "../../kernel/launch-argv.ts";
import { ArtifactError, asVersion, pad, publicOf, pyText, stamp, type Json } from "../../kernel/artifacts.ts";
import {
  artifactsHome, exportVersion, findAnywhere, findArtifact, guide, listFiles, locate, readStore,
  storePath, versionKept,
} from "../../plugins/artifacts/store.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";

/** The commands the service answers itself. */
export const READ_COMMANDS = new Set(["list", "where", "show", "export", "guide", "--version"]);

export type ArtifactOptions = {
  args: string[]; cwd: string; home: string; modDir: string;
  env?: Record<string, string | undefined>; run: RuntimeRunner;
};

type Parsed = { command: string; words: string[]; flags: Record<string, string | true> };

const VALUE_FLAGS = new Set(["--folder", "--version", "--out"]);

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

  throw new ArtifactError(`unknown command: ${command}`);
}

const listText = (artifacts: Json[]): string => {
  const lines = artifacts.length ? [] : ["No artifacts."];
  for (const art of artifacts) lines.push(`${pad(pyText(art.id), 32)} v${pad(pyText(art.version), 3)} ${pyText(art.title)}`);
  return `${lines.join("\n")}\n`;
};
