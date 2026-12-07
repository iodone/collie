// What `herdr-app check --print-spec` found in an artifact's built UI, and what is wrong with a
// recipe.json: the warnings an agent gets before an artifact is published. Pure; running the check
// and reading the recipe are IO.

import { basename } from "node:path";
import { pyRepr } from "./artifacts.ts";

export type Json = Record<string, any>;

/** The width the check narrows to: a phone. */
export const NARROW = 320;

export const RECIPE_TYPES = new Set([
  "heading", "text", "list", "table", "chart", "stats", "image", "pair", "code", "callout", "columns", "tabs",
  "details", "divider", "choice", "form", "button", "buttons",
]);

/** A task's proof, as herdr-task finds it ("HAT-2: ... · Proof"): always a recipe. */
export const PROOF = /\bproof\b/i;

export const NOT_RECIPE = "{src} is a custom panel (main.js): only the Herdr window runs it, so the web app on the person's phone shows "
  + "just a picture of it. Write it as a recipe instead (recipe.json: text, tables, charts, pictures, forms; "
  + "`collie artifact guide`). Only when a recipe truly can't do it (a game, a live tool), publish it with --custom.";

const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Python's repr for the values a recipe check names. */
function repr(value: unknown): string {
  if (typeof value === "string") return pyRepr(value);
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(value);
  return JSON.stringify(value);
}

/** What's wrong with a recipe.json, in words (core/recipe.js's problems(), its main rules). */
export function recipeProblems(recipe: unknown, files: string[]): string[] {
  if (!isObject(recipe) || recipe.recipe !== 1) return ['recipe.json needs "recipe": 1.'];
  const out: string[] = [];
  const walk = (blocks: unknown, at: string): void => {
    if (!Array.isArray(blocks)) {
      out.push(`${at || "blocks"}: must be a list of blocks.`);
      return;
    }
    blocks.forEach((block, index) => {
      const where = `${at}${index + 1}`;
      if (!isObject(block) || !RECIPE_TYPES.has(block.type)) {
        out.push(`block ${where}: type must be one of ${[...RECIPE_TYPES].sort().join(", ")}.`);
        return;
      }
      const type = block.type as string;
      const sources = type === "image" ? [block.src]
        : type === "pair" ? [(block.before ?? {}).src, (block.after ?? {}).src] : [];
      for (const source of sources) {
        if (typeof source !== "string" || !files.includes(source)) {
          out.push(`block ${where} (${type}): ${repr(source)} isn't a file beside recipe.json.`);
        }
      }
      // a button: words, and a reply, a plain https link or both (core/recipe.js buttonProblem)
      const buttons = type === "button" ? [block] : type === "buttons" ? (block.items ?? [null]) : [];
      for (const raw of buttons) {
        const button = isObject(raw) ? raw : {};
        const href = button.href;
        if (typeof button.label !== "string" || !(typeof button.reply === "string" || typeof href === "string")) {
          out.push(`block ${where} (${type}): a button needs a label and a reply or an href.`);
        }
        if (href !== undefined && href !== null && !(typeof href === "string" && /^https:\/\/[^\s"<>]+$/.test(href))) {
          out.push(`block ${where} (${type}): href must be an https:// link.`);
        }
      }
      if (type === "columns") {
        (block.columns ?? []).forEach((column: unknown, at2: number) => walk(column, `${where}.${at2 + 1}.`));
      } else if (type === "tabs") {
        (block.tabs ?? []).forEach((tab: unknown, at2: number) => walk(isObject(tab) ? tab.blocks : undefined, `${where}.${at2 + 1}.`));
      } else if (type === "details") {
        walk(block.blocks, `${where}.`);
      }
    });
  };
  if (!recipe.blocks) return ['"blocks" must be a list with at least one block.'];
  walk(recipe.blocks, "");
  return out;
}

// ---- the element tree the check prints ----------------------------------------------------------

const ARGUMENT = /(Number|Str|Bool)\((".*?(?<!\\)"|[^)]*)\)/g;

function specArgs(text: string): unknown[] {
  const out: unknown[] = [];
  for (const [, kind, value] of text.matchAll(ARGUMENT)) {
    if (kind === "Number") {
      const parsed = Number.parseFloat(value);
      out.push(Number.isNaN(parsed) ? value : parsed);
    } else if (kind === "Str") {
      try {
        out.push(JSON.parse(value));
      } catch {
        out.push(value.replace(/^"|"$/g, ""));
      }
    } else {
      out.push(value === "true");
    }
  }
  return out;
}

/** The `.name[args]` calls of one line; `:hover(...)` and other `:` parts are skipped. */
export function specCalls(rest: string): Record<string, unknown[]> {
  const calls: Record<string, unknown[]> = {};
  let i = 0;
  const n = rest.length;
  while (i < n) {
    const c = rest[i];
    if ((c === "." || c === ":") && i + 1 < n && /[A-Za-z_]/.test(rest[i + 1])) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(rest[j])) j++;
      const name = rest.slice(i + 1, j);
      let args: unknown[] = [];
      if (j < n && (rest[j] === "[" || rest[j] === "(")) {
        const open = rest[j];
        const close = open === "[" ? "]" : ")";
        let depth = 0;
        let k = j;
        let quote = false;
        while (k < n) {
          const ch = rest[k];
          if (ch === '"' && !(k > 0 && rest[k - 1] === "\\")) quote = !quote;
          else if (!quote && ch === open) depth += 1;
          else if (!quote && ch === close) {
            depth -= 1;
            if (depth === 0) break;
          }
          k += 1;
        }
        args = specArgs(rest.slice(j + 1, k));
        j = k + 1;
      }
      if (c === ".") calls[name] = args;
      i = j;
    } else {
      i += 1;
    }
  }
  return calls;
}

export type SpecNode = { name: string; calls: Record<string, unknown[]>; kids: SpecNode[]; text: string | null; src?: string | null };

/** One element a line, indented, its style calls after it, text as `text "..."`. */
export function parseSpec(text: string): SpecNode | null {
  const root: SpecNode = { name: "root", calls: {}, kids: [], text: null };
  const stack: [number, SpecNode][] = [[-1, root]];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("check ")) continue;
    const indent = line.length - line.replace(/^ +/, "").length;
    const body = line.trim();
    let node: SpecNode;
    if (body.startsWith('text "')) {
      let value: string;
      try {
        value = JSON.parse(body.slice(5));
      } catch {
        value = body.slice(6, -1);
      }
      node = { name: "text", calls: {}, kids: [], text: value };
    } else {
      const at = body.indexOf(" ");
      const name = at < 0 ? body : body.slice(0, at);
      const rest = at < 0 ? "" : body.slice(at + 1);
      node = { name, calls: specCalls(rest), kids: [], text: null };
      if (name === "image" || name === "svg") {
        const src = rest.match(/^"((?:[^"\\]|\\.)*)"/);
        node.src = src ? src[1] : null;
      }
    }
    while (stack[stack.length - 1][0] >= indent) stack.pop();
    stack[stack.length - 1][1].kids.push(node);
    stack.push([indent, node]);
  }
  return root.kids[0] ?? null;
}

function num(calls: Record<string, unknown[]>, name: string, fallback = 0): number {
  const value = calls[name];
  return value && typeof value[0] === "number" ? (value[0] as number) : fallback;
}

/** The first text inside an element, to name it. */
export function words(node: SpecNode, limit = 40): string {
  if (node.text) return node.text.trim().slice(0, limit);
  for (const kid of node.kids) {
    const found = words(kid, limit);
    if (found) return found;
  }
  return "";
}

export function label(node: SpecNode): string {
  const ident = node.calls.id;
  const text = words(node);
  if (text) return `\u201c${text}\u201d`;
  return ident && ident.length ? `#${ident[0]}` : node.name;
}

/** About the narrowest the element can get: fixed widths and rows of them, plus padding.
 *  Text wraps; truncated, clipped and min_w(0) elements shrink. Returns (px, element that sets it). */
export function minWidth(node: SpecNode): [number, SpecNode | null] {
  const c = node.calls;
  if (node.name === "text") return [0, null];
  const fixed = Math.max(num(c, "w"), num(c, "size"), num(c, "min_w"));
  let pad = num(c, "p") * 2 + num(c, "px") * 2 + num(c, "pl") + num(c, "pr");
  pad += 2 * (num(c, "border") || ("border_1" in c ? 1 : "border_2" in c ? 2 : 0));
  const shrinks = ["truncate", "overflow_hidden", "overflow_x_hidden", "overflow_scroll", "overflow_x_scroll",
    "overflow_x_scrollbar", "overflow_scrollbar"].some((name) => name in c);
  const kids = node.kids.map(minWidth);
  const row = node.name === "h_flex" || "flex_row" in c || ("flex" in c && !("flex_col" in c) && node.name === "div");
  let content = 0;
  let who: SpecNode | null = null;
  if (!kids.length || shrinks) {
    content = 0;
    who = null;
  } else if (row && !("flex_wrap" in c)) {
    const gap = num(c, "gap_x") || num(c, "gap");
    content = kids.reduce((sum, kid) => sum + kid[0], 0) + gap * (kids.length - 1);
    const wide = kids.filter((kid) => kid[0] > 0).length;
    who = wide > 1 ? node : kids.reduce((best, kid) => (kid[0] > best[0] ? kid : best))[1];
  } else {
    const best = kids.reduce((first, kid) => (kid[0] > first[0] ? kid : first));
    content = best[0];
    who = best[1];
  }
  content += pad;
  if ("min_w" in c && num(c, "min_w") === 0 && !("w" in c) && !("size" in c)) return [0, null];
  if (fixed >= content) return [fixed, fixed > 0 ? node : null];
  return [content, who];
}

type Rgba = [number, number, number, number];

export function rgba(color: unknown): Rgba | null {
  let s = String(color ?? "").trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{3,8}$/.test(s) || ![3, 4, 6, 8].includes(s.length)) return null;
  if (s.length === 3 || s.length === 4) s = [...s].map((ch) => ch + ch).join("");
  const channel = (at: number): number => Number.parseInt(s.slice(at, at + 2), 16);
  const alpha = s.length === 8 ? channel(6) / 255 : 1;
  return [channel(0), channel(2), channel(4), alpha];
}

/** Python's round(): half to even. */
const pyRound = (value: number): number => {
  const floor = Math.floor(value);
  const rest = value - floor;
  if (rest === 0.5) return floor % 2 === 0 ? floor : floor + 1;
  return Math.round(value);
};

export function over(top: Rgba, under: Rgba): Rgba {
  const [r, g, b, a] = top;
  return [pyRound(r * a + under[0] * (1 - a)), pyRound(g * a + under[1] * (1 - a)), pyRound(b * a + under[2] * (1 - a)), 1];
}

export function contrast(x: Rgba, y: Rgba): number {
  const channel = (value: number): number => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = (c: Rgba): number => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
  const [a, b] = [lum(x), lum(y)].sort((p, q) => q - p);
  return (a + 0.05) / (b + 0.05);
}

const hex = (c: Rgba): string => `#${[c[0], c[1], c[2]].map((part) => part.toString(16).padStart(2, "0")).join("")}`;

/** Text whose color is too close to what's behind it: [(text, fg, bg, ratio)]. */
export function hardToRead(node: SpecNode, fg: Rgba | null = null, bg: Rgba | null = null, out: [string, string, string, number][] = []): [string, string, string, number][] {
  const c = node.calls;
  if ("bg" in c && rgba(c.bg ? c.bg[0] : null)) {
    const mine = rgba(c.bg[0]) as Rgba;
    bg = bg ? over(mine, bg) : (mine[3] >= 1 ? mine : null);
  }
  if ("text_color" in c && rgba(c.text_color ? c.text_color[0] : null)) fg = rgba(c.text_color[0]) as Rgba;
  if (node.name === "text" && node.text && node.text.trim() && fg && bg) {
    const shown = over(fg, bg);
    const ratio = contrast(shown, bg);
    if (ratio < 2.2) out.push([node.text.trim().slice(0, 40), hex(shown), hex(bg), ratio]);
  }
  for (const kid of node.kids) hardToRead(kid, fg, bg, out);
  return out;
}

/** What the check found in the built UI, as warnings for the agent. */
export function review(specs: { dark?: string; light?: string }): string[] {
  const warn: string[] = [];
  const dark = parseSpec(specs.dark ?? "");
  if (dark !== null) {
    const [width, who] = minWidth(dark);
    if (width > NARROW) {
      const row = who !== null && (who.name === "h_flex" || "flex" in who.calls) && who.kids.length > 1;
      const where = who !== null ? ` ${row ? "The row with " : ""}${label(who)} is too wide.` : "";
      warn.push(`At ${NARROW} px wide it doesn't fit: it needs about ${pyRound(width)} px.${where} Let it wrap, shrink or scroll.`);
    }
  }
  for (const look of ["light", "dark"] as const) {
    const tree = parseSpec(specs[look] ?? "");
    if (tree === null) continue;
    const seen = new Set<string>();
    // Behind the panel: the block's theme background and foreground (graphite / paper).
    const base = look === "light" ? ["#ffffff", "#1b1b1e"] : ["#17191d", "#eeeeef"];
    for (const [text, fg, bg, ratio] of hardToRead(tree, rgba(base[1]), rgba(base[0]))) {
      if (seen.has(text)) continue;
      seen.add(text);
      warn.push(`In ${look}, \u201c${text}\u201d is hard to read: ${fg} on ${bg} (${ratio.toFixed(1)}:1). Use theme() colors.`);
      if (seen.size >= 4) break;
    }
  }
  return warn.slice(0, 8);
}

// ---- an older GPUI artifact as a recipe ------------------------------------------------------------
// Shepherdr 3.1 draws artifacts from recipes on both sides. An artifact made before is drawn once by
// herdr-app check (its element tree, as the window builds it), and that tree becomes recipe blocks:
// headings, text, lists, code, pictures, and a bordered card as a callout. Interactive ones (a game)
// keep only their words and pictures; the old version stays, viewable in the window.

const BULLET = /^[\u2022\u00b7\u2023\u2013-]\s+(?=\S)/;
const SCROLL_X = ["overflow_x_scroll", "overflow_x_scrollbar"];

/** All the words inside an element, in order. */
export function leafText(node: SpecNode): string {
  if (node.text) return node.text;
  return node.kids.map(leafText).filter(Boolean).join(" ").trim();
}

/** An element that holds words only (not other elements): one line, heading or code. */
export const isLeaf = (node: SpecNode): boolean =>
  Boolean(node.text) || (node.kids.length > 0 && node.kids.every((kid) => kid.name === "text"));

/** An element's words a line each (a row's side by side), as in a terminal box. */
export function linesOf(node: SpecNode): string[] {
  if (isLeaf(node)) return [leafText(node).replace(/\s+$/, "")];
  if (node.name === "h_flex" || "flex_row" in node.calls) {
    return [node.kids.flatMap(linesOf).filter(Boolean).join(" ").replace(/\s+$/, "")];
  }
  return node.kids.flatMap(linesOf);
}

const has = (node: SpecNode, name: string): boolean => node.name === name || node.kids.some((kid) => has(kid, name));

const strong = (calls: Record<string, unknown[]>): boolean =>
  "font_semibold" in calls || "font_bold" in calls || "font_medium" in calls || num(calls, "font_weight") >= 500;

/** The recipe blocks an element shows. */
export function blocksOf(node: SpecNode, size = 13): Json[] {
  size = num(node.calls, "text_size", size);
  if (node.name === "image" && node.src) return [{ type: "image", src: basename(node.src) }];
  if (node.name === "svg" || node.name === "text") {
    return node.name === "text" && node.text && node.text.trim() ? [{ type: "text", md: node.text }] : [];
  }
  const kids = node.kids;
  const c = node.calls;
  const page = "size_full" in c || "overflow_y_scrollbar" in c || "overflow_y_scroll" in c || "max_w" in c;
  // a terminal box: lines that don't wrap (or a monospace font, or scrolling sideways) on a card
  if (!page && kids.length && !isLeaf(node) && !has(node, "image") && (
    "font_family" in c || SCROLL_X.some((name) => name in c)
    || (("border_1" in c || "bg" in c) && kids.some((kid) => "whitespace_nowrap" in kid.calls || "font_family" in kid.calls)))) {
    return [{ type: "code", text: linesOf(node).join("\n").replace(/^\n+|\n+$/g, "") }];
  }
  // a bullet row: a small empty mark, then words
  if (node.name === "h_flex" && kids.length === 2 && !kids[0].kids.length && !kids[0].text && leafText(kids[1])) {
    return [{ type: "_item", md: leafText(kids[1]) }];
  }
  // words side by side: a label and its words ("Before  the old text"), or a table's row (gathered after)
  if (node.name === "h_flex" && kids.length && kids.every(isLeaf) && kids.length <= 6) {
    const parts = kids.map(leafText).filter(Boolean);
    if (parts.length >= 2) {
      return [{
        type: "_row", cells: parts,
        head: strong(c) || kids.filter((kid) => leafText(kid)).every((kid) => strong(kid.calls)),
      }];
    }
    return parts.length ? [{ type: "text", md: parts[0] }] : [];
  }
  if (isLeaf(node) && leafText(node)) {
    const t = leafText(node);
    if ("font_family" in c) return [{ type: "code", text: t }];
    // a bullet written into the words ("• Not shown live")
    if (BULLET.test(t)) return [{ type: "_item", md: t.replace(BULLET, "") }];
    if (("font_semibold" in c || "font_bold" in c || num(c, "font_weight") >= 600) && t.length <= 120) {
      return [{ type: "heading", text: t, level: size >= 14 ? 2 : 3 }];
    }
    if ("font_medium" in c && t.length <= 60 && !/[.:;,]$/.test(t.replace(/\s+$/, ""))) {
      return [{ type: "heading", text: t, level: 3 }];
    }
    return [{ type: "text", md: t }];
  }
  const out: Json[] = [];
  for (const kid of kids) out.push(...blocksOf(kid, size));
  // a bordered card of words: one callout
  if (!page && ("border_1" in c || "bg" in c) && "p" in c && out.length
    && out.every((block) => ["text", "heading", "_item"].includes(block.type)) && out.length > 1 && out.length <= 12) {
    const title = out[0].type === "heading" ? out[0].text : null;
    const rest = title ? out.slice(1) : out;
    const md = rest.map((block) => (block.type === "_item" ? `- ${block.md}` : (block.md ?? `**${block.text}**`))).join("\n");
    return [{ type: "callout", tone: "info", ...(title ? { title } : {}), md }];
  }
  return out;
}

/** One row of words alone: "**Before** the old text", or its parts with dots between. */
export function rowText(cells: string[]): Json {
  if (cells.length === 2 && cells[0].length <= 24) return { type: "text", md: `**${cells[0]}** ${cells[1]}` };
  return { type: "text", md: cells.join(" \u00b7 ") };
}

/** The recipe a drawn artifact shows: bullet rows gathered into lists, rows of words under a header row into tables. */
export function recipeFromSpec(spec: string): { recipe: number; blocks: Json[] } {
  const root = parseSpec(spec);
  const raw: Json[] = root ? blocksOf(root) : [];
  raw.forEach((block, at) => {
    if (block.type === "text" && BULLET.test(block.md)) raw[at] = { type: "_item", md: block.md.replace(BULLET, "") };
  });
  // under a "Not proven" heading, its lines are a list
  let under = false;
  raw.forEach((block, at) => {
    if (block.type === "heading") under = /^not proven\b/i.test(String(block.text).trim());
    else if (under && block.type === "text") raw[at] = { type: "_item", md: block.md };
    else if (under && block.type !== "_item") under = false;
  });
  const blocks: Json[] = [];
  let items: string[] = [];
  let rows: Json[] = [];
  const flushRows = (): void => {
    if (rows.length >= 2 && rows[0].head && rows.every((row) => row.cells.length === rows[0].cells.length)) {
      blocks.push({ type: "table", columns: rows[0].cells, rows: rows.slice(1).map((row) => row.cells) });
    } else {
      for (const row of rows) blocks.push(rowText(row.cells));
    }
    rows = [];
  };
  for (const block of [...raw, null]) {
    if (block && block.type === "_item") {
      if (rows.length) flushRows();
      items.push(block.md);
      continue;
    }
    if (items.length) {
      blocks.push({ type: "list", items });
      items = [];
    }
    if (block && block.type === "_row" && (!rows.length || (block.cells.length === rows[0].cells.length && !block.head))) {
      rows.push(block);
      continue;
    }
    if (rows.length) flushRows();
    if (block && block.type === "_row") {
      rows.push(block);
      continue;
    }
    if (block) blocks.push(block);
  }
  return { recipe: 1, blocks: blocks.length ? blocks : [{ type: "text", md: "(This artifact showed nothing to keep.)" }] };
}

// What a drawn element tree can't keep: a panel that answers clicks or reads data while open (tabs, filters, a
// form, a game, files read live). Those are converted by hand (convert --id <id> --recipe <dir>) or stay custom.
const LIVE: [RegExp, string][] = [
  [/\.on_click\(|\.on_mouse_(down|up|move)\(|\.on_key_down\(/, "it answers clicks (tabs, filters, a form, a game)"],
  [/\breadTextFile\(|\bexec\(|\bfetch\(/, "it reads its data while open"],
  [/cx\.timer\.every/, "it changes over time"],
];

/** Why a GPUI artifact's drawing alone can't make its recipe (empty: it can). */
export function liveParts(texts: string[]): string[] {
  const why: string[] = [];
  for (const text of texts) {
    for (const [pattern, reason] of LIVE) {
      if (pattern.test(text) && !why.includes(reason)) why.push(reason);
    }
  }
  return why;
}
