import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as tokens from "./tokens.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (path) => readFileSync(join(root, path), "utf8");
const checks = [];
const check = (name, ok) => checks.push({ name, ok: Boolean(ok) });
const find = (node, id) => node?.id === id ? node : (node?.children ?? []).map((child) => find(child, id)).find(Boolean) ?? null;

check("token geometry", JSON.stringify(tokens.H) === JSON.stringify({ xs: 20, sm: 24, lg: 32 })
  && JSON.stringify(tokens.TEXT) === JSON.stringify({ id: 11, label: 12, body: 13, title: 15 })
  && JSON.stringify(tokens.RADIUS) === JSON.stringify({ control: 6, card: 8, bubble: 12 }));
check("semantic status colors", tokens.STATUS.dark.needs === "#ff6369" && tokens.STATUS.light.ready === "#30a46c");
const ui = read("lib/ui.js");
check("runtime consumes tokens", ui.includes('from "./tokens.js"') && ui.includes('STATUS[dark() ? "dark" : "light"]'));
check("canonical UI has no raw colors", !/#[0-9a-fA-F]{6}/.test(ui));
for (const mod of ["collie-space", "collie-close-space", "collie-worktree"]) {
  const source = read(`mods/${mod}/main.js`);
  check(`${mod} uses shared dialog actions`, source.includes('from "./lib/ui.js"') && source.includes("dialogFooter("));
}
for (const mod of ["collie-files", "collie-changes"])
  check(`${mod} has worktree subtabs`, read(`mods/${mod}/main.js`).includes('from "./lib/worktree-tabs.js"'));
check("Changes is not a top-level button", !read("mods/collie-tabs/main.js").includes('panelButton("changes"'));
const spaces = read("mods/collie-spaces/main.js");
check("Spaces omit ahead/behind", !spaces.includes("g.ahead") && !spaces.includes("g.behind") && !spaces.includes("HEAD...@{upstream}"));
const layout = JSON.parse(read("layouts/collie.json"));
const ticket = find(layout, "collie-ticket-body");
check("Ticket defaults to Detail", ticket?.active === "collie-ticket-detail");
check("Ticket has Detail, Terminal, Receipts", JSON.stringify(ticket?.children?.map((child) => child.id).sort()) === JSON.stringify(["collie-ticket-detail", "collie-ticket-receipts", "collie-ticket-term"]));
check("direction has five decisions", ["THESIS", "OWN-WORLD", "STORY", "FIRST VIEWPORT", "FORM", "FINISH"].every((name) => read("design/direction.md").includes(`**${name}**`)));
const design = read("DESIGN.md");
check("DESIGN has twelve chapters", Array.from({ length: 13 }, (_, index) => `## ${index}.`).every((heading) => design.includes(heading)));

let failed = 0;
for (const item of checks) {
  console.log(`${item.ok ? "ok" : "FAIL"} ${item.name}`);
  if (!item.ok) failed += 1;
}
console.log(`design checks: ${checks.length - failed}/${checks.length} passed`);
if (failed) process.exitCode = 1;
