// `collie artifact <command>`: every command the CLI asks for, answered here — what only reads the
// store (a folder's artifacts, where they are listed, one artifact and its versions, a version's
// files copied out, the guide) and what writes (publish, update, rm, convert, note, picture, pull,
// link, open, new, pack). The words are the artifact CLI's own: the mod parses the --json answer,
// and a person reads the rest.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fieldText, jsonText } from "../../kernel/format.ts";
import {
  ArtifactError, asVersion, isRecipe, KEEP, NO_LINK, noteBody, pad, PICTURE, publicOf, rectOf, SHOW, stamp,
  type Json,
} from "../../kernel/artifacts.ts";
import { liveParts, NARROW, NOT_RECIPE, PROOF, recipeFromSpec } from "../../kernel/artifact-spec.ts";
import {
  artifactsHome, checkArtifact, copyFiles, cropShot, drawSpec, expandUser, exportVersion, findAnywhere, findArtifact, gather,
  guide, keeper,
  everyArtifact, localMod, locate, me, newArtifact, notesRel, packVersion, pruneNotes, pruneVersions, pullFrom, readStore,
  removeArtifact, spawn, storePath, versionDir, versionKept, versionKind, writeMod, writeStore,
} from "../../plugins/artifacts/store.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import type { StoreRoot } from "../../plugins/task/store.ts";
import type { Database } from "bun:sqlite";
import { migrateArtifacts } from "../../plugins/state/migrate.ts";

/** The commands the service answers itself: what only reads the store, and the writes that need no
 *  check by the Herdr app and no picture. */
const COMMANDS = new Set([
  "list", "where", "show", "export", "guide", "--version", "rm", "new", "link", "open", "publish", "update", "pack", "pull", "note",
  "picture", "convert",
]);

/** Whether the service answers this command line. */
export function serviceAnswers(args: string[]): boolean {
  return COMMANDS.has(args[0] ?? "");
}

export type ArtifactOptions = {
  args: string[]; cwd: string; home: string; modDir: string;
  /** The database the artifact lists live in. */
  db: Database;
  env?: Record<string, string | undefined>; run: RuntimeRunner;
  /** The task store a bound artifact's task is read from. */
  taskRoot: StoreRoot;
};

type Parsed = { command: string; words: string[]; flags: Record<string, string | true> };

const VALUE_FLAGS = new Set(["--folder", "--version", "--out", "--from", "--beside", "--direction", "--title", "--id", "--task", "--note",
  "--text", "--spot", "--image", "--shot", "--panel", "--area", "--recipe"]);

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

/** What a read command answers: its stdout (or, for pack, the tar it wrote), or the error it
 *  would print. */
export async function artifactRead(input: ArtifactOptions): Promise<{ text?: string; tar?: string }> {
  const { command, words, flags } = parseArtifactArgs(input.args);
  const json = flags.json === true;
  try {
    const answered = await answer(command, words, flags, json, input);
    return typeof answered === "string" ? { text: answered } : { tar: answered.tar.toString("base64") };
  } catch (error) {
    if (!(error instanceof ArtifactError)) throw error;
    throw new Error(json ? jsonText({ error: error.message }) : `collie-artifact: ${error.message}`);
  }
}

async function answer(
  command: string, words: string[], flags: Record<string, string | true>, json: boolean, input: ArtifactOptions,
): Promise<string | { tar: Buffer }> {
  const root = artifactsHome({ env: input.env ?? {}, home: input.home, modDir: input.modDir, db: input.db });
  // A store this machine has not read before may still hold an older Collie's lists.
  migrateArtifacts(input.db, root.store);

  if (command === "--version") return out("1");
  if (command === "guide") return guide(root.modDir);

  if (command === "list") {
    if (flags.all === true) {
      const all = everyArtifact(input.db, root.store).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      const payload = { artifacts: all.map(publicOf) };
      if (json) return out(jsonText(payload));
      return listText(payload.artifacts);
    }
    const loc = await locate({ path: typeof flags.folder === "string" ? flags.folder : null, cwd: input.cwd, home: input.home, run: input.run });
    const store = readStore({ db: input.db, store: root.store, loc, home: input.home });
    const payload = {
      folder: loc.folder, name: loc.name, store: input.db.filename, slug: store.slug,
      artifacts: (store.data.artifacts ?? []).map(publicOf),
    };
    if (json) return out(jsonText(payload));
    return listText(payload.artifacts);
  }

  if (command === "where") {
    const loc = await locate({ path: typeof flags.folder === "string" ? flags.folder : null, cwd: input.cwd, home: input.home, run: input.run });
    const { slug } = storePath(input.db, root.store, loc.folder, input.home);
    // The list is in the database now: that file is what `store` and `read` name.
    return out(jsonText({ folder: loc.folder, kind: loc.kind, name: loc.name, store: input.db.filename, slug, files: root.files, read: input.db.filename }));
  }

  if (command === "show") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const loc = findAnywhere(input.db, root.store, ref);
    const store = readStore({ db: input.db, store: root.store, loc, home: input.home });
    const art = findArtifact(store, ref);
    if (json) return out(jsonText(publicOf(art)));
    const lines = [`${fieldText(art.title)}  (${fieldText(art.id)}, v${fieldText(art.version)})`];
    for (const version of [...(art.versions ?? [])].reverse()) {
      lines.push(`  v${fieldText(version.v)}  ${stamp(version.at)}  ${version.note ?? ""}`);
    }
    return `${lines.join("\n")}\n`;
  }

  if (command === "export") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const loc = findAnywhere(input.db, root.store, ref);
    const store = readStore({ db: input.db, store: root.store, loc, home: input.home });
    const asked = typeof flags.version === "string" && flags.version !== "" ? Number(flags.version) : null;
    const art = asVersion(findArtifact(store, ref), Number.isFinite(asked as number) ? asked : null, versionKept(root.files));
    const path = exportVersion({
      files: root.files, art, cwd: input.cwd, home: input.home,
      out: typeof flags.out === "string" ? flags.out : null,
    });
    if (json) return out(jsonText({ id: art.id, version: art.version, path }));
    return out(path);
  }

  if (command === "rm") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const loc = findAnywhere(input.db, root.store, ref);
    writeStore({ db: input.db, store: root.store, loc, home: input.home }, (store, touch) => {
      const art = findArtifact(store, ref);
      store.data.artifacts.splice(store.data.artifacts.indexOf(art), 1);
      touch();
    });
    removeArtifact({ files: root.files, app: root.app, id: ref });
    return json ? out(jsonText({ removed: ref })) : out(`Removed ${ref}.`);
  }

  if (command === "new") {
    const dir = words[0];
    if (!dir) throw new ArtifactError("a folder is needed");
    return out(newArtifact({ dir, home: input.home, app: root.app, custom: flags.custom === true, cwd: input.cwd }));
  }

  if (command === "link") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    // Known here, unless --from says the artifact is on another machine (that machine decides).
    if (typeof flags.from !== "string") findAnywhere(input.db, root.store, ref);
    // Collie has no web app of its own: there is never a link to give, and that is not a failure.
    if (json) return out(jsonText({ id: ref, link: null, note: NO_LINK }));
    return out(NO_LINK);
  }

  if (command === "pack") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const loc = findAnywhere(input.db, root.store, ref);
    const store = readStore({ db: input.db, store: root.store, loc, home: input.home });
    const art = asVersion(findArtifact(store, ref), versionFlag(flags), versionKept(root.files));
    return { tar: await packVersion({ root, art }) };
  }

  if (command === "pull") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const machine = typeof flags.from === "string" ? flags.from : null;
    const version = versionFlag(flags);
    const mod = machine
      ? await pullFrom({ root, id: ref, machine, version, env: input.env })
      : localMod({ root, id: ref, version });
    return json ? out(jsonText({ mod })) : out(mod);
  }

  if (command === "note") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const text = typeof flags.text === "string" ? flags.text : "";
    if (!text.trim()) throw new ArtifactError("--text is needed: what the person wrote");
    const version = versionFlag(flags);
    let image = typeof flags.image === "string" ? flags.image : null;
    if (typeof flags.shot === "string") {
      // A window shot is cut down to the panel with the spot outlined, and the shot itself goes.
      const notes = join(root.store, "notes");
      pruneNotes(notes, Date.now());
      const out = join(notes, `${ref}-v${version ?? 0}-${Date.now()}.png`);
      try {
        if (typeof flags.panel === "string" && typeof flags.area === "string") {
          const cut = await cropShot({
            shot: flags.shot, panel: rectOf(flags.panel), area: rectOf(flags.area), out,
            app: root.app, env: input.env,
          });
          if (cut) image = out;
        }
      } finally {
        rmSync(flags.shot, { force: true });
      }
    }
    const machine = typeof flags.from === "string" ? flags.from : null;
    if (machine) {
      // The machine that holds the artifact answers with its own collie, as pull --from does.
      const args = ["note", ref, "--text", text, "--json",
        ...(version ? ["--version", String(version)] : []),
        ...(typeof flags.spot === "string" ? ["--spot", flags.spot] : [])];
      if (image) {
        const rel = join(notesRel(root), basename(image));
        const written = await spawn("hc", ["file", "write", "--on", machine, rel], { stdin: readFileSync(image), env: input.env });
        if (written.code === 0) args.push("--image", `~/${rel}`);
      }
      const answered = await spawn("hc", ["exec", "--on", machine, "--", "collie", "artifact", ...args], { env: input.env });
      let out: Json;
      try {
        const lines = answered.stdout.toString().trim().split("\n");
        out = JSON.parse(lines[lines.length - 1] ?? "");
      } catch {
        throw new ArtifactError(answered.stderr.toString().trim() || `Couldn't reach ${machine}.`);
      }
      if (out.error) throw new ArtifactError(String(out.error));
      out.to = `${machine}/${out.to}`;
      return json ? out(jsonText(out)) : out(`Sent to ${out.to}.`);
    }
    const loc = findAnywhere(input.db, root.store, ref);
    const store = readStore({ db: input.db, store: root.store, loc, home: input.home });
    const art = findArtifact(store, ref);
    const seen = version ?? art.version;
    const { to, why } = await keeper({ art, folder: loc.folder, root, env: input.env, taskRoot: input.taskRoot });
    const body = noteBody({
      id: art.id, title: art.title, version: seen, latest: art.version,
      spot: typeof flags.spot === "string" ? flags.spot : null, text, image,
    });
    const sent = await spawn("hc", ["send", to, body], { env: input.env });
    if (sent.code !== 0) {
      throw new ArtifactError(sent.stderr.toString().trim() || sent.stdout.toString().trim() || `Couldn't send it to ${to}.`);
    }
    const answer = { to, why, version: seen, image };
    return json ? out(jsonText(answer)) : out(`Sent to ${to} (${why}).`);
  }

  if (command === "picture") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    const version = versionFlag(flags);
    if (version === null) throw new ArtifactError("--version is needed: the version the picture shows");
    const notes = join(root.store, "notes");
    let src: string | null = typeof flags.image === "string" ? expandUser(flags.image, input.home) : null;
    let cut: string | null = null;
    if (typeof flags.shot === "string") {
      mkdirSync(notes, { recursive: true });
      cut = join(notes, `${ref}-v${version}-picture-${Date.now()}.png`);
      let ok = false;
      try {
        ok = typeof flags.panel === "string" && await cropShot({
          shot: flags.shot, panel: rectOf(flags.panel), area: null, out: cut, app: root.app, env: input.env,
        });
      } finally {
        rmSync(flags.shot, { force: true });
      }
      if (!ok) throw new ArtifactError("Couldn't cut the panel from the window's picture.");
      src = cut;
    }
    if (!src || !existsSync(src)) {
      throw new ArtifactError("Give --shot and --panel (a window shot and the panel in it), or --image.");
    }
    try {
      const machine = typeof flags.from === "string" ? flags.from : null;
      if (machine) {
        // The machine that holds the artifact keeps it, through its own collie.
        const rel = join(notesRel(root), basename(src));
        const written = await spawn("hc", ["file", "write", "--on", machine, rel], { stdin: readFileSync(src), env: input.env });
        if (written.code !== 0) throw new ArtifactError(`Couldn't send the picture to ${machine}.`);
        const answered = await spawn("hc", ["exec", "--on", machine, "--", "collie", "artifact", "picture", ref,
          "--version", String(version), "--image", `~/${rel}`, "--json"], { env: input.env });
        let far: Json;
        try {
          const lines = answered.stdout.toString().trim().split("\n");
          far = JSON.parse(lines[lines.length - 1] ?? "");
        } catch {
          throw new ArtifactError(answered.stderr.toString().trim() || `Couldn't reach ${machine}.`);
        }
        if (far.error) throw new ArtifactError(String(far.error));
        return json ? out(jsonText(far)) : out(`Kept on ${machine}.`);
      }
      const loc = findAnywhere(input.db, root.store, ref);
      const kept = await writeStore({ db: input.db, store: root.store, loc, home: input.home }, (store, touch) => {
        const art = findArtifact(store, ref);
        const entry = (art.versions ?? []).find((version_: Json) => version_.v === version) ?? null;
        const dir = versionDir(root.files, art.id, version);
        if (!entry || !dir) throw new ArtifactError(`v${version} of ${ref} isn't kept.`);
        if (versionKind(root.files, art.id, version) === "recipe") {
          throw new ArtifactError("A recipe needs no picture: the web app draws it.");
        }
        copyFileSync(src as string, join(dir, PICTURE));
        entry.kind = "custom";
        entry.picture = Date.now();
        touch();
        return { id: art.id, version, picture: entry.picture as number };
      });
      return json ? out(jsonText(kept)) : out(`Kept the picture of ${kept.id} v${kept.version}.`);
    } finally {
      // a picture sent here from another machine (notes/), or cut here
      const inNotes = (file: string | null): boolean => {
        if (!file) return false;
        try { return dirname(realpathSync(file)) === realpathSync(notes); } catch { return false; }
      };
      for (const file of new Set([cut, inNotes(src) ? src : null])) {
        if (file) rmSync(file, { force: true });
      }
    }
  }

  if (command === "convert") {
    if (words.length) throw new ArtifactError(`convert takes no artifact id: it is --id ${words[0]}`);
    return convert(flags, json, root, input);
  }

  if (command === "open") {
    const ref = words[0];
    if (!ref) throw new ArtifactError("an artifact's id is needed");
    // Known here, unless --from says it is on another machine (that machine decides).
    if (typeof flags.from !== "string") findAnywhere(input.db, root.store, ref);
    const screen = await askScreen(ref, input);
    let window: string | null = null;
    let why: string | null = null;
    try {
      window = await openWindow(ref, flags, root, input);
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
    if (json) {
      return out(jsonText({ id: ref, link: null, screen, window, ...(why ? { error: why } : {}) }));
    }
    const lines: string[] = [];
    if (screen) lines.push("Asked the person's screen to show it: the web app opens it on the page they use, if one is open.");
    if (window) lines.push(`Opened ${window} in the window here.`);
    else if (why) lines.push(`The window here couldn't open it: ${why}`);
    lines.push(NO_LINK);
    return `${lines.join("\n")}\n`;
  }

  if (command === "publish" || command === "update") {
    return publish(command, words, flags, json, root, input);
  }

  throw new ArtifactError(`unknown command: ${command}`);
}

/** Check a recipe folder and publish it: a new artifact, or with --id (or `update`) a new version. */
type PublishOptions = {
  /** A conversion publishes in the maker's name: its publisher and task stay, and it keeps its place. */
  asMaker?: boolean; noInstall?: boolean; dir?: string; id?: string | null; note?: string | null;
};

async function publish(
  command: string, words: string[], flags: Record<string, string | true>, json: boolean,
  root: ReturnType<typeof artifactsHome>, input: ArtifactOptions, options: PublishOptions = {},
): Promise<string> {
  const update = command === "update";
  const dir = options.dir ?? (update ? words[1] : words[0]);
  const id = options.id !== undefined ? options.id : (update ? words[0] : (typeof flags.id === "string" && flags.id ? flags.id : null));
  if (!dir) throw new ArtifactError("a folder with recipe.json is needed");
  const { src, files } = gather(dir, input.home, input.cwd);
  const custom = !isRecipe(files);
  if (custom && flags.custom !== true) throw new ArtifactError(NOT_RECIPE.replace("{src}", src));
  const who = options.asMaker ? { terminal: null, task: null } : await me(input.env ?? {}, input.taskRoot);
  const loc = id && typeof flags.folder !== "string"
    ? findAnywhere(input.db, root.store, id)
    : await locate({ path: typeof flags.folder === "string" ? flags.folder : null, cwd: input.cwd, home: input.home, run: input.run });

  const outcome = await writeStore({ db: input.db, store: root.store, loc, home: input.home }, async (store, touch) => {
    let art: Json;
    let title: string;
    if (id) {
      art = findArtifact(store, id);
      title = (typeof flags.title === "string" && flags.title) || art.title;
    } else {
      if (typeof flags.title !== "string" || !flags.title) throw new ArtifactError('Give it a title: --title "Coverage by package".');
      title = flags.title;
      const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/^-+|-+$/g, "") || "artifact";
      let aid: string;
      do {
        aid = `${base}-${randomBytes(2).toString("hex")}`;
      } while (existsSync(join(root.files, aid)));
      art = { id: aid, created: Date.now(), versions: [] };
      store.data.artifacts.unshift(art);
    }
    // A task's agent names its task first: "HAT-2: Coverage by package".
    const task = (typeof flags.task === "string" && flags.task) || art.task || who.task;
    if (task && !title.toUpperCase().startsWith(task.toUpperCase())) title = `${task}: ${title}`;
    const drop = (): never => {
      if (!id) store.data.artifacts.splice(store.data.artifacts.indexOf(art), 1);
      throw new ArtifactError("A task's proof is always a recipe (recipe.json), so the person can open it on their phone too. "
        + "`collie artifact guide` shows how (A task's proof).");
    };
    if (custom && PROOF.test(title)) drop();
    const version = ((art.versions?.length ? art.versions[art.versions.length - 1].v : 0) as number) + 1;
    const draft = { ...art, title, version, folder: loc.folder };
    const { error, warnings } = await checkArtifact({ src, files, art: draft, modDir: root.modDir, env: input.env });
    if (error) {
      if (!id) store.data.artifacts.splice(store.data.artifacts.indexOf(art), 1);
      throw new ArtifactError(`herdr-app check failed, nothing was published:\n${error}`);
    }
    const keep = join(root.files, art.id, `v${version}`);
    copyFiles(src, files, keep);
    const at = Date.now();
    const publisher = options.asMaker ? (art.publisher ?? null) : who.terminal;
    // each version's kind (the web draws a recipe, and shows a custom one's picture); older ones from their files
    for (const older of art.versions ?? []) {
      if (!("kind" in older)) {
        const kind = versionKind(root.files, art.id, older.v);
        if (kind) older.kind = kind;
      }
    }
    Object.assign(art, { title, version, folder: loc.folder, publisher, task, at: options.asMaker ? (art.at ?? at) : at, files });
    const note = options.note ?? (typeof flags.note === "string" ? flags.note : null);
    art.versions.push({
      v: version, at, publisher, kind: custom ? "custom" : "recipe",
      ...(note ? { note } : {}),
    });
    for (const old of art.versions.slice(0, -KEEP)) rmSync(join(root.files, art.id, `v${old.v}`), { recursive: true, force: true });
    art.versions = art.versions.slice(-KEEP);
    // Newest first; a conversion keeps the artifact's time and place in the list.
    if (!options.asMaker) {
      store.data.artifacts.splice(store.data.artifacts.indexOf(art), 1);
      store.data.artifacts.unshift(art);
    }
    touch();
    const installed = options.noInstall ? null : writeMod({
      src: keep, files, art, mod: `art-${art.id}`, agent: publisher, app: root.app, modDir: root.modDir,
    });
    pruneVersions(root.app, art);
    return { art, version, title, isCustom: custom, installed, warnings };
  });

  const { art, version, title, isCustom, installed, warnings } = outcome;
  if (json) {
    return `${jsonText({ ...publicOf(art), mod: `art-${art.id}`, installed: Boolean(installed), warnings })}\n`;
  }
  const lines = [`Published ${art.id} v${version}: ${title}`,
    `Kept in ${root.files}; \`collie artifact export ${art.id} --out DIR\` copies its files out.`];
  if (isCustom) {
    lines.push("A custom panel: the web app on the person's phone shows only a picture of it, taken when the window "
      + "shows this version. A recipe opens everywhere: make it one when you can.");
  }
  if (warnings.length) {
    lines.push("", `The check (light, dark, ${NARROW} px wide) found what to fix, then update it:`);
    for (const warning of warnings) lines.push(`  - ${warning}`);
  } else {
    lines.push(`Checked in light and dark and at ${NARROW} px wide: nothing to fix. (The check reads the built UI; it doesn't take a picture.)`);
  }
  return `${lines.join("\n")}\n`;
}

/** Asks the web app's page the person uses to open it: the label herdr.show on this agent's own
 *  terminal. True once asked (whether a page is on screen to show it, only the serving machine knows). */
async function askScreen(id: string, input: ArtifactOptions): Promise<boolean> {
  // The caller's terminal, not the service's own environment: an agent's `collie artifact open` asks
  // the person's screen through the terminal it runs in, and the service is not in that terminal.
  // The CLI forwards the terminal it was run in; a caller that says nothing gets no screen.
  const env = input.env ?? {};
  const me = env.HC_TERMINAL_ID;
  if (!me || !Bun.which("hc", env.PATH ? { PATH: env.PATH } : undefined)) return false;
  const ask = { id: randomBytes(4).toString("hex"), at: Date.now(), artifact: id };
  try {
    await input.run("hc", ["label", me, `${SHOW}=${jsonText(ask, { compact: true })}`], { env });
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
  if (!Bun.which("herdr-app", { PATH: input.env?.PATH })) return null;
  const mod = typeof flags.from === "string"
    ? await pullFrom({ root, id: ref, machine: flags.from, version: null, env: input.env })
    : localMod({ root, id: ref, version: null });
  const args = flags.tab === true
    ? ["do", "tab.new", "--mod", mod]
    : ["do", "pane.split", "--direction", typeof flags.direction === "string" ? flags.direction : "right", "--mod", mod,
      ...(typeof flags.beside === "string" ? ["--pane", flags.beside] : [])];
  try {
    await input.run("herdr-app", args, { env: input.env ?? {} });
  } catch (error) {
    throw new ArtifactError(error instanceof Error ? error.message : String(error));
  }
  return mod;
}

/** A line on stdout. */
const out = (line: string): string => `${line}\n`;

const versionFlag = (flags: Record<string, string | true>): number | null => {
  const value = typeof flags.version === "string" && flags.version !== "" ? Number(flags.version) : null;
  return Number.isFinite(value as number) ? value : null;
};

const listText = (artifacts: Json[]): string => {
  const lines = artifacts.length ? [] : ["No artifacts."];
  for (const art of artifacts) lines.push(`${pad(fieldText(art.id), 32)} v${pad(fieldText(art.version), 3)} ${fieldText(art.title)}`);
  return `${lines.join("\n")}\n`;
};

/** Each older artifact of this machine as a recipe: into --out (look first), or with --publish as
 *  its newest version (kept, not installed: the window installs it when opened; the GPUI versions
 *  stay). One that answers clicks or reads data while open is listed instead (--force converts what
 *  it draws); `--id <id> --recipe <dir>` publishes a recipe written by hand for it. */
async function convert(
  flags: Record<string, string | true>, json: boolean, root: ReturnType<typeof artifactsHome>, input: ArtifactOptions,
): Promise<string> {
  const note = "as a recipe: opens in the window and on the web";
  if (typeof flags.recipe === "string") {
    const ref = typeof flags.id === "string" ? flags.id : null;
    if (!ref) throw new ArtifactError("--recipe needs --id: the artifact it's for.");
    const loc = findAnywhere(input.db, root.store, ref);
    const store = readStore({ db: input.db, store: root.store, loc, home: input.home });
    const art = findArtifact(store, ref);
    const { files } = gather(flags.recipe, input.home, input.cwd);
    if (!isRecipe(files)) throw new ArtifactError(`${flags.recipe} has no recipe.json (or has a main.js).`);
    await publish("publish", [], {}, true, root, input, { asMaker: true, noInstall: true, dir: flags.recipe, id: art.id, note });
    const res = { converted: [{ id: art.id, by: "hand" }], already: [], by_hand: [], failed: [] };
    return json ? out(jsonText(res)) : out(`Converted ${art.id} (by hand).`);
  }
  if (!Bun.which("herdr-app", { PATH: input.env?.PATH })) {
    throw new ArtifactError("herdr-app isn't here: it draws each artifact once to read what it shows.");
  }
  const done: Json[] = [];
  const skipped: string[] = [];
  const hand: [string, string][] = [];
  const failed: [string, string][] = [];
  for (const art of everyArtifact(input.db, root.store)) {
    if (typeof flags.id === "string" && art.id !== flags.id) continue;
    const files: string[] = art.files ?? [];
    if (files.includes("recipe.json") && !files.includes("main.js")) {
      skipped.push(art.id);
      continue;
    }
    const src = versionDir(root.files, art.id, art.version);
    if (!src) {
      failed.push([art.id, "its files are gone"]);
      continue;
    }
    const texts = files.filter((file) => file.endsWith(".js") || file.endsWith(".mjs"))
      .map((file) => { try { return readFileSync(join(src, file), "utf8"); } catch { return ""; } });
    const why = liveParts(texts);
    if (why.length && flags.force !== true) {
      hand.push([art.id, why.join("; ")]);
      continue;
    }
    const drawn = await drawSpec({ src, files, art, env: input.env });
    if (drawn === null) {
      failed.push([art.id, "it doesn't draw"]);
      continue;
    }
    const recipe = recipeFromSpec(drawn);
    const pics = [...new Set(recipe.blocks.filter((block) => block.type === "image").map((block) => String(block.src)))]
      .filter((pic) => files.includes(pic)).sort();
    recipe.blocks = recipe.blocks.filter((block) => block.type !== "image" || pics.includes(String(block.src)));
    const dir = typeof flags.out === "string" ? join(flags.out, art.id) : mkdtempSync(join(tmpdir(), "collie-artifact-recipe-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "recipe.json"), JSON.stringify(recipe, null, 1));
    for (const pic of pics) copyFileSync(join(src, pic), join(dir, pic));
    if (flags.publish === true) {
      await publish("publish", [], {}, true, root, input, { asMaker: true, noInstall: true, dir, id: art.id, note });
    }
    done.push({
      id: art.id, blocks: recipe.blocks.length, pictures: pics.length,
      ...(typeof flags.out === "string" ? { out: dir } : {}),
    });
  }
  const res = {
    converted: done, already: skipped,
    by_hand: hand.map(([id, why]) => ({ id, why })),
    failed: failed.map(([id, why]) => ({ id, why })),
  };
  if (json) return out(jsonText(res));
  const lines = [
    `Converted ${done.length}, already recipes ${skipped.length}, by hand ${hand.length}, failed ${failed.length}.`,
    ...[...hand, ...failed].map(([id, why]) => `  ${id}: ${why}`),
  ];
  if (hand.length) {
    lines.push("By hand: write its recipe.json, then `collie artifact convert --id <id> --recipe <dir>`; "
      + "or --force converts what it draws now.");
  }
  return `${lines.join("\n")}\n`;
}
