// The artifact commands, as one script per sandbox. test/goldens/artifacts.json holds what the
// adapter printed for each step (recorded once, while it was still the baseline); the ported flow
// has to print the same words. Both sides run through here, so a step, a sandbox and a scrubbed
// answer mean the same thing to each.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Step = {
  name: string; args: string[];
  /** Compare the words only, wherever each side prints them: the baseline wrote this one to stderr
   *  with a zero exit, and the port answers with it as its text (the CLI prints an answer on stdout). */
  words?: boolean;
};
export type Case = { name: string; steps: Step[] };
export type Answer = { out: string; err: string; code: number };
export type Recorded = { name: string; steps: (Answer & { name: string })[] };
export type Sandbox = {
  base: string; home: string; store: string; app: string; bin: string; folder: string; env: Record<string, string>;
};

/** What a command answers with, given a sandbox: the adapter's process, or the ported flow. */
export type Exec = (args: string[], box: Sandbox) => Promise<Answer>;

const RECIPE = {
  recipe: 1,
  blocks: [
    { type: "text", md: "**92%** of lines are covered." },
    { type: "table", columns: ["Package", "Coverage"], rows: [["api", "88%"], ["web", "95%"]] },
    { type: "image", src: "pic.svg", caption: "A picture beside recipe.json" },
  ],
};
const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#2f81f7"/></svg>\n';

/** A store, a folder to publish from, and the two tools a command may ask for. */
export function sandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), "collie-artifacts-"));
  const home = join(base, "home");
  const store = join(base, "store");
  const app = join(base, "app");
  const bin = join(base, "bin");
  const folder = join(base, "work");
  for (const dir of [home, store, join(app, "mods"), bin, folder, join(folder, "report"), join(folder, "wrong"), join(folder, "broken"), join(folder, "panel")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(folder, "report", "recipe.json"), `${JSON.stringify(RECIPE, null, 2)}\n`);
  writeFileSync(join(folder, "report", "pic.svg"), PICTURE);
  writeFileSync(join(folder, "wrong", "recipe.json"), '{"recipe": 2}\n');
  writeFileSync(join(folder, "broken", "recipe.json"), "{ not json\n");
  writeFileSync(join(folder, "panel", "main.js"), "export default { draw() {} };\n");
  writeFileSync(join(bin, "hc"), `#!/bin/sh
case "$1 $2" in
  "get t1") echo '{"address":"t1","state":"live","labels":{"herdr.task":"work#1"}}' ;;
  *) echo '{}' ;;
esac
`);
  writeFileSync(join(bin, "herdr-app"), "#!/bin/sh\nexit 0\n");
  for (const name of ["hc", "herdr-app"]) chmodSync(join(bin, name), 0o755);
  // No terminal of the caller's: a publisher is what a case says, never what this machine runs in.
  const env = {
    ...(process.env as Record<string, string>),
    HOME: home, COLLIE_ARTIFACTS_HOME: store, HERDR_APP_HOME: app, PATH: `${bin}:${process.env.PATH ?? ""}`,
  };
  delete env.HC_TERMINAL_ID;
  delete env.HERDR_BROWSER_TASK;
  return { base, home, store, app, bin, folder, env };
}

export const CASES: Case[] = [
  { name: "reads", steps: [
    { name: "version", args: ["--version"] },
    { name: "guide", args: ["guide"] },
    { name: "list", args: ["list"] },
    { name: "list-json", args: ["list", "--json"] },
    { name: "list-all-json", args: ["list", "--all", "--json"] },
    { name: "where", args: ["where"] },
    { name: "where-json", args: ["where", "--json"] },
    { name: "show-missing", args: ["show", "nope"] },
    { name: "show-missing-json", args: ["show", "nope", "--json"] },
  ] },
  { name: "lifecycle", steps: [
    { name: "publish-json", args: ["publish", "./report", "--title", "Coverage by package", "--json"] },
    { name: "list", args: ["list"] },
    { name: "list-json", args: ["list", "--json"] },
    { name: "list-all-json", args: ["list", "--all", "--json"] },
    { name: "show", args: ["show", "{id}"] },
    { name: "show-json", args: ["show", "{id}", "--json"] },
    { name: "note", args: ["note", "{id}", "--text", "Look at this"] },
    { name: "note-json", args: ["note", "{id}", "--text", "Look at this", "--json"] },
    { name: "update-json", args: ["update", "{id}", "./report", "--title", "Coverage by package", "--note", "second", "--json"] },
    { name: "show-after-update", args: ["show", "{id}"] },
    { name: "export", args: ["export", "{id}", "--out", "{base}/out", "--json"] },
    { name: "export-v1", args: ["export", "{id}", "--version", "1", "--out", "{base}/out2", "--json"] },
    { name: "export-v9", args: ["export", "{id}", "--version", "9", "--out", "{base}/out3", "--json"] },
    { name: "link", args: ["link", "{id}"], words: true },
    { name: "link-json", args: ["link", "{id}", "--json"], words: true },
    { name: "rm-json", args: ["rm", "{id}", "--json"] },
    { name: "rm", args: ["rm", "{id}"] },
    { name: "list-after-rm", args: ["list", "--json"] },
    { name: "rm-missing", args: ["rm", "nope", "--json"] },
  ] },
  { name: "new", steps: [
    { name: "new", args: ["new", "{base}/fresh"] },
    { name: "new-again", args: ["new", "{base}/fresh"] },
    { name: "new-custom", args: ["new", "--custom", "{base}/panel"] },
    { name: "new-custom-again", args: ["new", "--custom", "{base}/panel"] },
  ] },
  { name: "refusals", steps: [
    { name: "wrong-recipe", args: ["publish", "./wrong", "--title", "Wrong", "--json"] },
    { name: "wrong-recipe-text", args: ["publish", "./wrong", "--title", "Wrong"] },
    { name: "custom-without-flag", args: ["publish", "./panel", "--title", "Panel"] },
    { name: "no-such-folder", args: ["publish", "./missing", "--title", "Gone"] },
    { name: "export-missing", args: ["export", "nope", "--out", "{base}/out", "--json"] },
  ] },
  { name: "pack", steps: [
    { name: "publish", args: ["publish", "./report", "--title", "Coverage by package", "--json"] },
    { name: "pack", args: ["pack", "{id}"] },
    { name: "pack-json", args: ["pack", "{id}", "--json"] },
    { name: "pack-missing", args: ["pack", "nope"] },
  ] },
  { name: "pull", steps: [
    { name: "publish", args: ["publish", "./report", "--title", "Coverage by package", "--json"] },
    { name: "pull", args: ["pull", "{id}"] },
    { name: "pull-json", args: ["pull", "{id}", "--json"] },
    { name: "pull-from", args: ["pull", "{id}", "--from", "vm", "--json"] },
  ] },
  { name: "task-binding", steps: [
    { name: "publish", args: ["publish", "./report", "--title", "Bound", "--task", "WORK-1", "--json"] },
    { name: "show-json", args: ["show", "{id}", "--json"] },
    { name: "list-json", args: ["list", "--json"] },
  ] },
];

/** What a tar holds, as words: its entries' names, sorted. The bytes carry the files' times. */
export function tarEntries(tar: Buffer): string {
  const listed = spawnSync("tar", ["-tf", "-"], { input: tar, encoding: "utf8" }).stdout ?? "";
  return `tar:${listed.split("\n").filter(Boolean).sort().join(" ")}`;
}

const idsIn = (text: string): string[] => {
  const found: string[] = [];
  for (const match of text.matchAll(/"id": "([^"]+)"/g)) found.push(match[1]);
  return found;
};

/** Everything a machine or a run changes: the sandbox's paths, an id's random tail, a clock. */
export function scrub(text: string, box: Sandbox, ids: string[]): string {
  // A store key is the folder's path with its separators turned into dashes.
  let out = text.replaceAll(box.base, "{BASE}").replaceAll(box.base.replaceAll("/", "-").replace(/^-/, ""), "{DASHED}");
  for (const id of ids) out = out.replaceAll(id, "{ID}");
  return out
    .replace(/\b\d{13}\b/g, "{MS}")
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, "{STAMP}");
}

/** One case in one sandbox: every step, with `{base}` and `{id}` filled in as the run goes. */
export async function runCase(item: Case, exec: Exec, box: Sandbox): Promise<Recorded> {
  const ids: string[] = [];
  const steps: Recorded["steps"] = [];
  for (const step of item.steps) {
    const args = step.args.map((arg) => arg.replaceAll("{base}", box.base).replaceAll("{id}", ids[0] ?? "{id}"));
    const answer = await exec(args, box);
    for (const id of idsIn(answer.out)) if (!ids.includes(id)) ids.push(id);
    steps.push(step.words
      ? { name: step.name, out: scrub(answer.out + answer.err, box, ids), err: "", code: answer.code }
      : { name: step.name, out: scrub(answer.out, box, ids), err: scrub(answer.err, box, ids), code: answer.code });
  }
  return { name: item.name, steps };
}
