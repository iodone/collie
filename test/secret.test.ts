// collie-secret: one vault under a temporary HOME, a fake hc for the agent's terminal.
// The same twenty-one cases the Python suite ran, now without Python anywhere in them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const CLI = join(REPO, "bin", "collie-secret");
const SOURCE = readFileSync(CLI, "utf8");

let base = "";
let home = "";
let fakeBin = "";
let log = "";

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "collie-secret-test-"));
  home = join(base, "home");
  fakeBin = join(base, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  log = join(base, "hc.log");
  writeFileSync(log, "");
  const hc = join(fakeBin, "hc");
  writeFileSync(hc, `#!/bin/sh
echo "$*" >> "$FAKE_HC_LOG"
case "$1" in
  get) printf '{"state":"live","pid":%s,"labels":{}}\\n' "$FAKE_HC_PID" ;;
  *) exit 0 ;;
esac
`);
  chmodSync(hc, 0o755);
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

type Result = { code: number; out: string; err: string };

async function runCli(args: string[], options: { expected?: number; input?: string; env?: Record<string, string>; terminal?: string | null } = {}): Promise<Result> {
  const environment: Record<string, string> = {
    ...process.env as Record<string, string>,
    HOME: home,
    PATH: `${fakeBin}:/usr/bin:/bin`,
    FAKE_HC_LOG: log,
    FAKE_HC_PID: String(process.pid),
  };
  delete environment.COLLIE_SECRETS_HOME;
  if (options.terminal === null) delete environment.HC_TERMINAL_ID;
  else environment.HC_TERMINAL_ID = options.terminal ?? "t1";
  Object.assign(environment, options.env ?? {});
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    stdin: new TextEncoder().encode(options.input ?? ""), stdout: "pipe", stderr: "pipe", env: environment,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ code, err }).toEqual({ code: options.expected ?? 0, err: expect.any(String) });
  return { code, out, err };
}

const vault = (): string => join(home, ".local/share/collie/secrets/vault.json");
const labels = (): string[] => readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("label "));
const keep = async (name: string, value: string, why = ""): Promise<Result> =>
  runCli(["set", name, ...(why ? ["--why", why] : [])], { input: `${value}\n` });
const mode = (path: string): number => statSync(path).mode & 0o777;

describe("collie-secret", () => {
  test("set creates an owner-only vault in Collie's store", async () => {
    await keep("GITHUB_TOKEN", "ghp_example_value", "for pushes");
    const data = JSON.parse(readFileSync(vault(), "utf8"));
    expect(data.version).toBe(1);
    const entry = data.secrets.GITHUB_TOKEN;
    expect(entry.value).toBe("ghp_example_value");
    expect(entry.why).toBe("for pushes");
    expect(Number.isInteger(entry.at)).toBe(true);
    expect(mode(join(home, ".local/share/collie/secrets"))).toBe(0o700);
    expect(mode(vault())).toBe(0o600);
    // the store Collie's chat writes, never shepherdr's
    expect(await Bun.file(join(home, ".herdr")).exists()).toBe(false);
  });

  test("set replaces a value and keeps the other names", async () => {
    await keep("A_TOKEN", "first-value");
    await keep("B_TOKEN", "second-value");
    await keep("A_TOKEN", "third-value");
    const data = JSON.parse(readFileSync(vault(), "utf8"));
    expect(Object.keys(data.secrets).sort()).toEqual(["A_TOKEN", "B_TOKEN"]);
    expect(data.secrets.A_TOKEN.value).toBe("third-value");
  });

  test("list shows names only", async () => {
    await keep("OPENAI_API_KEY", "sk-secret-value");
    const result = await runCli(["list"]);
    expect(result.out).toContain("OPENAI_API_KEY");
    expect(result.out + result.err).not.toContain("sk-secret-value");
    expect(result.out.trim()).toBe("OPENAI_API_KEY");
  });

  test("list without a vault hints how to ask", async () => {
    const result = await runCli(["list"]);
    expect(result.out).toContain("collie secret ask NAME");
    expect(await Bun.file(vault()).exists()).toBe(false);
  });

  test("run injects values and masks the output", async () => {
    await keep("MY_TOKEN", "opensesame-123");
    const result = await runCli(["run", "MY_TOKEN", "--", "sh", "-c", 'printf %s "$MY_TOKEN"']);
    expect(result.out).toBe("[MY_TOKEN hidden]");
    expect(result.out + result.err).not.toContain("opensesame-123");
  });

  test("run masks stderr and keeps the exit code", async () => {
    await keep("MY_TOKEN", "opensesame-123");
    const result = await runCli(["run", "MY_TOKEN", "--", "sh", "-c", 'echo "leak $MY_TOKEN" >&2; exit 3'], { expected: 3 });
    expect(result.err).toContain("[MY_TOKEN hidden]");
    expect(result.err).not.toContain("opensesame-123");
  });

  test("run takes several names", async () => {
    await keep("A_TOKEN", "value-a-1234");
    await keep("B_TOKEN", "value-b-1234");
    const result = await runCli(["run", "A_TOKEN,B_TOKEN", "--", "sh", "-c", 'echo "$A_TOKEN/$B_TOKEN"']);
    expect(result.out.trim()).toBe("[A_TOKEN hidden]/[B_TOKEN hidden]");
  });

  test("run with a missing name asks for it", async () => {
    const result = await runCli(["run", "MISSING_TOKEN", "--", "true"], { expected: 1 });
    expect(result.err).toContain("collie secret ask MISSING_TOKEN");
    expect(result.err).not.toContain("Traceback");
  });

  test("run without a command is refused", async () => {
    const result = await runCli(["run", "MY_TOKEN"], { expected: 1 });
    expect(result.err).toContain("Say what to run");
  });

  test("ask sets the chat label with its why", async () => {
    const result = await runCli(["ask", "NEW_TOKEN", "--why", "for the deploy"]);
    expect(result.out).toContain("End your turn");
    expect(labels()).toEqual(["label t1 collie.secret.ask.NEW_TOKEN=for the deploy"]);
  });

  test("ask without a why leaves a dash", async () => {
    await runCli(["ask", "NEW_TOKEN"]);
    expect(labels()).toEqual(["label t1 collie.secret.ask.NEW_TOKEN=-"]);
  });

  test("ask says already kept unless forced", async () => {
    await keep("MY_TOKEN", "opensesame-123");
    const result = await runCli(["ask", "MY_TOKEN", "--why", "again"]);
    expect(result.out).toContain("already kept");
    expect(labels()).toEqual([]);
    await runCli(["ask", "MY_TOKEN", "--why", "wrong one", "--force"]);
    expect(labels()).toEqual(["label t1 collie.secret.ask.MY_TOKEN=wrong one"]);
  });

  test("ask rejects a name that is not an environment variable", async () => {
    const result = await runCli(["ask", "not/a/name"], { expected: 1 });
    expect(result.err).toContain("like an environment variable");
    expect(labels()).toEqual([]);
  });

  test("agent commands need this process's terminal", async () => {
    await keep("MY_TOKEN", "opensesame-123");
    const none = await runCli(["list"], { expected: 1, terminal: null });
    expect(none.err).toContain("$HC_TERMINAL_ID");
    const other = await runCli(["list"], { expected: 1, env: { FAKE_HC_PID: "1" } });
    expect(other.err).toContain("doesn't run in terminal t1");
    const remote = await runCli(["list"], { expected: 1, terminal: "other/terminal" });
    expect(remote.err).toContain("$HC_TERMINAL_ID");
  });

  test("names --json has no values", async () => {
    await keep("MY_TOKEN", "opensesame-123", "for the deploy");
    const result = await runCli(["names", "--json"]);
    const rows = JSON.parse(result.out);
    expect(rows.map((row: any) => row.name)).toEqual(["MY_TOKEN"]);
    expect(rows[0].why).toBe("for the deploy");
    expect("value" in rows[0]).toBe(false);
    expect(result.out).not.toContain("opensesame-123");
    expect((await runCli(["names"])).out).toContain("MY_TOKEN");
  });

  test("rm forgets one", async () => {
    await keep("MY_TOKEN", "opensesame-123");
    await keep("OTHER_TOKEN", "another-value");
    expect((await runCli(["rm", "MY_TOKEN"])).out.trim()).toBe("Removed MY_TOKEN.");
    expect(Object.keys(JSON.parse(readFileSync(vault(), "utf8")).secrets)).toEqual(["OTHER_TOKEN"]);
    expect((await runCli(["rm", "MY_TOKEN"])).out.trim()).toBe("No MY_TOKEN kept.");
  });

  test("an empty value and an odd name are refused", async () => {
    const empty = await runCli(["set", "MY_TOKEN"], { expected: 1, input: "\n" });
    expect(empty.err).toContain("Give the value on stdin");
    expect(await Bun.file(vault()).exists()).toBe(false);
    const odd = await runCli(["set", "1nope"], { expected: 1, input: "value\n" });
    expect(odd.err).toContain("like an environment variable");
  });

  test("COLLIE_SECRETS_HOME moves the vault", async () => {
    const moved = join(base, "elsewhere");
    await runCli(["set", "MY_TOKEN"], { input: "opensesame-123\n", env: { COLLIE_SECRETS_HOME: moved } });
    expect(await Bun.file(join(moved, "vault.json")).exists()).toBe(true);
    expect(await Bun.file(vault()).exists()).toBe(false);
    expect(mode(moved)).toBe(0o700);
    expect(mode(join(moved, "vault.json"))).toBe(0o600);
  });

  test("a vault from the chat is readable", async () => {
    mkdirSync(join(home, ".local/share/collie/secrets"), { recursive: true });
    writeFileSync(vault(), `${JSON.stringify({
      version: 1,
      secrets: {
        B_TOKEN: { value: "value-b-1234", why: "b", at: 1 },
        A_TOKEN: { value: "value-a-1234", why: "a", at: 2 },
      },
    }, null, 2)}\n`);
    expect((await runCli(["list"])).out.split(/\s+/).filter(Boolean)).toEqual(["A_TOKEN", "B_TOKEN"]);
    const result = await runCli(["run", "A_TOKEN", "--", "sh", "-c", 'printf %s "$A_TOKEN"']);
    expect(result.out).toBe("[A_TOKEN hidden]");
  });

  test("a shepherdr vault is refused, not mistaken", async () => {
    mkdirSync(join(home, ".local/share/collie/secrets"), { recursive: true });
    writeFileSync(vault(), JSON.stringify({ version: 1, secrets: [{ name: "A_TOKEN", value: "v" }] }));
    const result = await runCli(["names"], { expected: 1 });
    expect(result.err).toContain("isn't a Collie vault");
  });

  test("no shepherdr paths", () => {
    expect(SOURCE).not.toContain(".herdr");
    expect(SOURCE).not.toContain("HERDR_SECRET");
    expect(SOURCE).toContain("collie.secret.ask.");
    expect(SOURCE).toContain(".local/share/collie/secrets");
  });
});
