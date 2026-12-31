// How a terminal runs an agent: its own commands allowed, no parent Claude Code session, in the
// person's shell, at low priority, and resumed. Pure: everything about this machine is passed in.

import { createHash } from "node:crypto";
import { jsonText } from "./format.ts";

export const ASK_TIMEOUT = 1800;
/** collie task's verbs an agent may run without asking. */
export const PUBLIC_OWN = ["status", "ready"];
/** collie-secret's verbs an agent may run without asking. */
export const SECRET = ["ask", "run", "list"];

/** Unset a parent Claude Code session's markers; keep the person's own Claude Code config. */
export const CLEAN_ENV = "for v in $(env | sed -nE 's/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_[A-Za-z0-9_]+)=.*/\\1/p' | "
  + "grep -vE '^CLAUDE_CODE_(USE|SKIP|DISABLE|ENABLE|MAX|OAUTH|CLIENT|API)_'); do unset \"$v\"; done;";

/** A worker starts below everything else, so it never takes the machine down. */
export const LOW = "echo 500 > /proc/self/oom_score_adj 2>/dev/null; "
  + "command -v ionice >/dev/null 2>&1 && ionice -c2 -n7 -p $$ >/dev/null 2>&1; "
  + "command -v taskpolicy >/dev/null 2>&1 && exec nice -n 10 taskpolicy -c utility \"$@\"; "
  + "exec nice -n 10 \"$@\"";

const agentKey = (argv: string[]): string => argv[0].split("/").at(-1)!;

/** One word for a shell: quoted only when it has to be. */
export function shellQuote(value: string): string {
  if (value.length > 0 && /^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/** Collie's own commands an agent may run without asking, as command prefixes. */
export function ownCommands(browserPath?: string | null): string[] {
  const out = ["alert", "feedback"].map((verb) => `collie ${verb}`);
  out.push(...[...PUBLIC_OWN, "show", "list"].map((verb) => `collie task ${verb}`));
  out.push(...SECRET.map((verb) => `collie secret ${verb}`));
  out.push("collie log");
  if (browserPath && /^[\w@%+=:,./-]+$/.test(browserPath)) out.push(browserPath, "herdr-browser");
  return out;
}

/** Claude's allow rules for this exact private path and the public service commands. */
export function ownRules(browserPath?: string | null): string[] {
  return ownCommands(browserPath).map((command) => `Bash(${command}:*)`);
}

/** omp's config overlay that allows the same commands, in omp's bash.patterns form. */
export function ompAllowConfig(browserPath?: string | null): string {
  const lines = ["bash:", "  patterns:"];
  for (const command of ownCommands(browserPath)) {
    // omp's * spans spaces, so "command*" would also allow "commandXYZ"; match the bare command
    // and the command followed by arguments instead.
    lines.push(`    - match: ${JSON.stringify(command)}`, "      approval: allow");
    lines.push(`    - match: ${JSON.stringify(`${command} *`)}`, "      approval: allow");
  }
  return `${lines.join("\n")}\n`;
}

/** An agent's argv with Collie's own commands allowed (Claude Code, Codex and omp). */
export function ownArgv(argv: string[], input: {
  entry: string; browserPath?: string | null;
  /** omp's allow overlay; added as `--config=` when the caller has written it. */
  ompConfig?: string | null;
  /** The settings file `--settings` may name instead of inline JSON, read by the caller. */
  readSettings?: (path: string) => unknown;
}): string[] {
  const out = [...argv];
  const key = agentKey(out);
  if (key === "claude") {
    const rules = ownRules(input.browserPath);
    if (rules.length === 0) return out;
    const index = out.slice(0, -1).indexOf("--settings");
    if (index >= 0) {
      let current: unknown = null;
      try { current = JSON.parse(out[index + 1]); } catch {
        try { current = input.readSettings?.(out[index + 1]) ?? null; } catch { current = null; }
      }
      if (current && typeof current === "object" && !Array.isArray(current)) {
        const settings = current as Record<string, unknown>;
        const permissions = { ...((settings.permissions as Record<string, unknown>) ?? {}) };
        permissions.allow = [...((permissions.allow as unknown[]) ?? []), ...rules];
        out[index + 1] = jsonText({ ...settings, permissions });
        return out;
      }
    }
    return [...out.slice(0, 1), "--settings", jsonText({ permissions: { allow: rules } }), ...out.slice(1)];
  }
  if (key === "omp") {
    const flag = input.ompConfig ? `--config=${input.ompConfig}` : null;
    if (!flag || out.includes(flag)) return out;
    return [...out.slice(0, 1), flag, ...out.slice(1)];
  }
  if (key === "codex") {
    // The entry is a program (it answers from the service): the hook runs it, not an interpreter.
    const hook = `${shellQuote(input.entry)} _allow --command ${shellQuote(input.entry)}`;
    // Codex runs a new hook only once trusted. This one hook's trust comes with it, for this launch
    // only: Codex's own key and hash for a -c hook, so no other hook is trusted by it.
    const identity = {
      event_name: "permission_request",
      hooks: [{ async: false, command: hook, timeout: ASK_TIMEOUT, type: "command" }],
    };
    const digest = createHash("sha256").update(jsonText(identity, { sortKeys: true, compact: true, ascii: false })).digest("hex");
    const key2 = "/<session-flags>/config.toml:permission_request:0:0";
    return [
      ...out.slice(0, 1), "--disable", "in_app_updates", "--disable", "daemon_updates",
      "-c", `hooks.PermissionRequest=[{hooks=[{type="command",command=${jsonText(hook)},timeout=${ASK_TIMEOUT}}]}]`,
      "-c", `hooks.state={${jsonText(key2)}={trusted_hash="sha256:${digest}"}}`,
      ...out.slice(1),
    ];
  }
  return out;
}

/** argv run without a parent Claude Code session's markers. */
export function cleanEnv(argv: string[]): string[] {
  return ["sh", "-c", `${CLEAN_ENV} exec "$@"`, "herdr-clean", ...argv];
}

/** Runs the agent in the person's interactive shell, as Herdr does: their functions and aliases
 *  apply, and the shell stays when the agent exits. */
export function inShell(argv: string[], shell: string, platform: string): string[] {
  const name = shell.split("/").at(-1) ?? "";
  const flag = platform === "darwin" ? "-lic" : "-ic";
  if (["bash", "zsh", "sh", "ksh", "dash"].includes(name)) return [shell, flag, '"$@"; exec "$0" -i', shell, ...argv];
  if (name === "fish") return [shell, flag, `${argv.map(shellQuote).join(" ")}; exec fish -i`];
  return argv;
}

/** The same agent continuing a session, or null for an agent that cannot. */
export function resumeArgv(argv: string[], session: string): string[] | null {
  const key = agentKey(argv);
  if (key === "claude") return [...argv, "--resume", session];
  if (key === "codex") return [argv[0], "resume", ...argv.slice(1), session];
  if (key === "omp") return [...argv, `--resume=${session}`];
  if (key === "pi") return [...argv, "--session-id", session];
  return null;
}

/** argv started low, in a scope of its own where there is one; as is when the person turned it off. */
export function lowPriority(argv: string[], name: string, input: {
  enabled?: boolean; platform: string;
  /** systemd-run's words for a scope of its own under the user manager, or null where there's none. */
  scope?: string[] | null; memoryCap?: number | null; unitSuffix: string;
}): string[] {
  if (input.enabled === false || input.platform.startsWith("win")) return argv;
  const out = ["sh", "-c", LOW, "herdr-low", ...argv];
  if (!input.scope) return out;
  const unit = `herdr-${name}-${input.unitSuffix}`.replace(/[^A-Za-z0-9_.-]+/g, "-");
  const cap = input.memoryCap;
  const memory = typeof cap === "number" && cap > 0 ? [`--property=MemoryHigh=${Math.trunc(cap)}G`] : [];
  return [...input.scope, `--unit=${unit}`, ...memory, "--", ...out];
}
