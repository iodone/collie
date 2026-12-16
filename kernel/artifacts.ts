// What an artifact is, as words and numbers: the store's slug, a record as the outside sees it, a
// version as it is asked for, the shape of what a mod folder may hold, and the files an installed
// mod carries. Pure; the store is IO.

import { pyJson } from "./launch-argv.ts";

export type Json = Record<string, any>;

/** A custom artifact's picture, as the window last showed it (kept beside that version's files). */
export const PICTURE = ".window.png";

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


/** A recipe artifact: recipe.json and no main.js of its own (the shared view draws it). */
export const isRecipe = (files: string[]): boolean => files.includes("recipe.json") && !files.includes("main.js");

/** An older version's mod: art-<id>--v3 (ids never hold "--"). */
export const versionMod = (base: string, version: number): string => `${base}--v${version}`;

/** The label that asks the person's screen to show an artifact. */
export const SHOW = "herdr.show";

/** Collie has no web app of its own yet: this is Shepherdr's, when the machine serves one. */
export const NO_LINK = "No web link here: Shepherdr's web app isn't served or hasn't linked this machine (collie has no "
  + "web app yet). The artifact itself is in the collie store; `export` copies its files out.";

/** artifact.js, written into the installed mod: who made it and how to answer them. */
export function helperJs(input: { art: Json; mod: string; agent?: string | null; machine?: string | null; custom?: boolean }): string {
  const art = input.art;
  return `// Written by collie-artifact each time this artifact is installed. Don't edit: it's replaced.
import { hc } from "herdr";

export const id = ${pyJson(art.id)};
export const title = ${pyJson(art.title)};
export const version = ${pyText(art.version)};
/** The newest version when this one was installed (an older version shows only when picked). */
export const latest = ${pyText(art.latest || art.version)};
export const folder = ${pyJson(art.folder)};
/** The machine the artifact (and its agent) is on, null for this one. */
export const machine = ${pyJson(input.machine ?? null)};
/** This mod's folder, for image() and svg(): asset("chart.svg") -> "mods/${input.mod}/chart.svg". */
export const dir = "mods/${input.mod}";
export const asset = (name) => \`\${dir}/\${name}\`;
/** The agent that made it (a terminal address), or null. */
export const agent = ${pyJson(input.agent ?? null)};
/** A custom panel (its own main.js), not a recipe: the window keeps a picture of it for the web app. */
export const custom = ${pyJson(Boolean(input.custom))};

/** Sends text to the agent that made this artifact, as a message it reads like the person's.
 *  Resolves true when it was delivered, false when that agent is gone. Call it from a click. */
export async function reply(text) {
  if (!agent) return false;
  const body = \`<hc from="artifact" id="\${id}" version="\${version}" title=\${JSON.stringify(title)}>\\n\${text}\\n</hc>\`;
  const r = await hc(["send", agent, body]);
  return r.code === 0;
}
`;
}

/** The mod's main.js once Mark up is laid over it. */
export const WRAPPER = `// Written by collie-artifact: the artifact (artifact-main.js) with Mark up laid over it
// (artifact-markup.js). Don't edit: it's replaced.
import Artifact from "./artifact-main.js";
import { markupInit, markupWrap } from "./artifact-markup.js";

export default class MarkedArtifact extends Artifact {
  init(props, cx) {
    if (super.init) super.init(props, cx);
    this.__herdrMark = markupInit(cx);
  }
  render(cx) {
    return markupWrap(this.__herdrMark, super.render(cx), cx);
  }
}
`;

/** What a recipe's main.js becomes: the shared view, which draws recipe.json natively. */
export const RECIPE_MAIN = `// Written by collie-artifact: this artifact is a recipe (recipe.json), drawn by the shared recipe view.
export { default } from "./recipe-view.js";
`;

/** What `new` starts a recipe with: a line, a table and a choice, each to replace. */
export const STARTER = {
  recipe: 1,
  blocks: [
    { type: "text", md: "One line on what this shows. Replace these blocks with yours (`collie artifact guide` lists them)." },
    { type: "table", columns: ["What", { label: "Value", align: "right" }], rows: [["Example", "42"]] },
    { type: "choice", question: "Does this look right?", options: [{ label: "Yes" }, { label: "Not yet" }] },
  ],
};

/** What `new --custom` starts a panel with. */
export const EXAMPLE = `import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme } from "herdr";
import { reply } from "./artifact.js";

// No title here: the viewer shows it right above this panel.
export default class Artifact extends View {
  init() { this.sent = false; }

  render() {
    const t = theme();
    return v_flex().size_full().p(16).gap(12).bg(t.background).text_color(t.foreground).text_size(13)
      .child(div().text_color(t.muted).child("Replace this with what you want to show."))
      .child(h_flex().gap(8)
        .child(div().id("ok").px(12).py(6).rounded(6).bg(t.solid).text_color(t.solid_foreground)
          .cursor_pointer().hover((s) => s.opacity(0.9))
          .on_click((_e, cx) => cx.spawn(async (cx) => { this.sent = await reply("Looks good."); cx.notify(); }))
          .child(this.sent ? "Sent" : "Looks good")));
  }
}
`;


/** A person's note as it goes into an agent's message: no tags, and quotes that cannot close one. */
export const attr = (value: unknown): string => String(value ?? "").replace(/[<>]/g, "").replaceAll('"', "\u201d");

/** A rect as the viewer's Mark up writes it: "x,y,w,h" in the window's logical px. */
export function rectOf(text: string): number[] {
  const parts = text.split(",").map((part) => Number.parseFloat(part));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) {
    throw new ArtifactError(`Not a rect (x,y,w,h): ${text}`);
  }
  return parts;
}

/** The message a note is sent as: what the person wrote, and what they were looking at. */
export function noteBody(input: {
  id: string; title: string; version: number; latest: number; spot?: string | null; text: string; image?: string | null;
}): string {
  const on = input.spot ? ` on="${attr(input.spot)}"` : "";
  const lines = [input.text.trim()];
  if (input.version !== input.latest) lines.push(`(Written on v${input.version}; the latest is v${input.latest}.)`);
  if (input.image) lines.push(`The artifact as they saw it, the spot outlined in blue: ${input.image}`);
  return `<hc from="artifact" id="${attr(input.id)}" version="${input.version}" title="${attr(input.title)}"${on}>\n`
    + `${lines.join("\n\n")}\n</hc>`;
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
