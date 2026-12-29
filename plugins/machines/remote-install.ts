// The program sync runs on the other machine: what to check or install comes in as JSON on stdin,
// what it found goes out as JSON on stdout. It stands alone on purpose — it runs before the files
// it installs are there, and nothing beside it is imported.
//
// Each file is written beside its place, its bytes checked against the manifest, tried when the
// manifest says it must run, the old one kept as <file>.bak, then swapped in in one step. A copy
// that changed there (a template someone edited) and a newer one are kept unless --force says
// otherwise. The stamp records what a sync installed, so a machine that is current is skipped.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, type as osType } from "node:os";
import { dirname, join } from "node:path";

type File = { path: string; sha: string; mode: number; at: number; protect?: boolean; test?: string[]; data?: string };
type Payload = { op: "check" | "install"; version: string; from: string; stamp: string; force?: boolean; files: File[] };

/** The states that are not a problem (the kernel's OK, which this program cannot import). */
const OK = new Set(["current", "installed", "own copy"]);

const sha = (path: string): string | null => {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; }
};
const isLink = (path: string): boolean => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };
const isFile = (path: string): boolean => { try { return lstatSync(path).isFile(); } catch { return false; } };

const x: Payload = JSON.parse(readFileSync(0, "utf8"));
const home = process.env.HOME ?? homedir();
const at = (rel: string): string => join(home, rel);

let stamp: Record<string, any> = {};
try { stamp = JSON.parse(readFileSync(at(x.stamp), "utf8")); } catch { /* nothing installed by a sync yet */ }
const rec: Record<string, { sha: string; at: number }> = stamp.files ?? {};
const out = {
  files: {} as Record<string, string>,
  stamp: { version: stamp.version, from: stamp.from, at: stamp.at } as Record<string, any>,
  bun: process.versions.bun ?? "",
  os: osType(),
  home,
};

for (const f of x.files) {
  const p = at(f.path);
  const r = rec[f.path] ?? {};
  const cur = sha(p);
  let st: string;
  if (isLink(p)) st = "own copy";
  else if (cur === f.sha) {
    st = "current";
    if (r.sha !== cur) rec[f.path] = { sha: cur, at: f.at };
  } else if (cur === null) st = "missing";
  else if (f.protect && cur !== r.sha && !x.force) st = "changed there";
  else if (r.sha === cur && (r.at ?? 0) > f.at && !x.force) st = "newer there";
  else st = "behind";

  if (x.op === "install" && (st === "missing" || st === "behind") && f.data !== undefined) {
    const tmp = `${p}.herdr-new`;
    try {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(tmp, Buffer.from(f.data, "base64"));
      chmodSync(tmp, f.mode);
      // The bytes are the manifest's, or nothing is swapped in.
      if (sha(tmp) !== f.sha) throw new Error("its bytes are not the ones the manifest names");
      if (f.test) {
        const t = spawnSync(process.execPath, [tmp, ...f.test], { timeout: 60_000, killSignal: "SIGKILL" });
        if (t.status !== 0) throw new Error(`its test failed: ${(t.stderr?.toString() || t.stdout?.toString() || "").trim().slice(-300)}`);
      }
      if (isFile(p)) copyFileSync(p, `${p}.bak`);
      renameSync(tmp, p);
      rec[f.path] = { sha: f.sha, at: f.at };
      st = "installed";
    } catch (error) {
      try { rmSync(tmp); } catch { /* it was never written */ }
      st = `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  out.files[f.path] = st;
}

if (x.op === "install") {
  const ok = Object.values(out.files).every((state) => OK.has(state));
  const next = { version: ok ? x.version : stamp.version, from: x.from, at: Date.now(), files: rec };
  mkdirSync(dirname(at(x.stamp)), { recursive: true });
  const tmp = `${at(x.stamp)}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 1));
  renameSync(tmp, at(x.stamp));
  out.stamp = { version: next.version, from: next.from, at: next.at };
}

process.stdout.write(`${JSON.stringify(out)}\n`);
