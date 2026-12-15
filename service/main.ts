import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { Ingress, type Dispatch } from "../kernel/ingress.ts";
import { judge, needsSpaceChoice, relevanceRefusal, type RelevanceRules, type Verdict } from "../kernel/pipeline.ts";
import { Ledger, ledgerId } from "../kernel/ledger.ts";
import { humanMessage } from "../kernel/message.ts";
import { assertRepodir, boundTasks, coordinate, recordOnlyRequest, systemQuestion, type CoordinateOptions, type CoordinatorResult } from "../kernel/coordinator.ts";
import { projectMessage, sameObject } from "../kernel/message-shape.ts";
import { renderBrief } from "../kernel/brief.ts";
import { spawnHerdrTask, waitForHerdrReceipt, herdrTaskSnapshot, defaultHerdrRunner, type HerdrAgentOptions } from "../plugins/agent/herdr.ts";
import { deliverGitlab } from "../plugins/delivery/gitlab.ts";
import { deliverGithub } from "../plugins/delivery/github.ts";
import { deliverIm } from "../plugins/delivery/im.ts";
import type { DeliveryRunner } from "../plugins/delivery/common.ts";
import { startApiServer } from "./answer-server.ts";
import { assertBodyInside, intakeEvent } from "./intake.ts";
import { APP_KEY_PATTERN, credentialOf, keyHash, loadIngressConfig } from "./ingress-config.ts";
import { parseEvery, pollSource, type Fetcher } from "./poll.ts";
import { loadObjects, parseObjectFlag, recordObject, type TaskObject } from "./objects.ts";
import { replyInput } from "./reply-input.ts";
import { readPollState, rememberSightings, writePollState, type Sighting } from "./poll-state.ts";
import { countActivity, emptyClientActivity, emptySourceActivity, readActivity, writeActivity } from "./activity.ts";
import { herdrSpaces, loadSpaceRegistry, spaceList, writeSpaces, type SpaceRegistry } from "./spaces.ts";
import { CollaborationRegistry } from "./collaboration.ts";
import { checkConnection, checkRepo, validateToken, type Check, type ConnectionCheck } from "./verify.ts";
import { coordinatorConfig, enqueueCoordinatorJob, runCoordinator, type CoordinatorRunner } from "../plugins/agent/coordinator.ts";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { approvalError, pendingRequest } from "../protocol/invariants.mjs";
import { loadProtocol } from "../protocol/validate.mjs";
import publicTaskCommands from "../protocol/task-commands.json" with { type: "json" };
import {
  DEFAULT_POLICY,
  MACHINE_KEYS,
  NOTIFY_KEYS,
  POLICY_MAX,
  TASK_STORE_KEYS,
  isPushedCopy,
  layerObject,
  machineKey,
  resolveMachine,
  resolveNotify,
  resolveCoordinator,
  resolvePolicy,
  resolveRoleRunner,
  resolveTaskStore,
  normalizeCoordinatorRunner,
  setCoordinatorRunner,
  setMachineKey,
  setNotifyKey,
  setPolicy,
  setRoleRunner,
  setTaskStoreKey,
  taskStoreForProcess,
  taskStoreValues,
  knownSpaces,
  POLICY_MAX,
} from "./settings.ts";

const execFileAsync = promisify(execFile);
const protocol = await loadProtocol(resolve(new URL("../protocol", import.meta.url).pathname));
type RuntimeRunner = (file: string, args: string[], options?: { cwd?: string; env?: Record<string, string> }) => Promise<string>;
const defaultRuntimeRunner: RuntimeRunner = async (file, args, options) => {
  try {
    const { stdout } = await execFileAsync(file, args, {
      maxBuffer: 4 * 1024 * 1024,
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
    });
    return stdout;
  } catch (error) {
    const stdout = error && typeof error === "object" && "stdout" in error ? error.stdout : null;
    const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : null;
    const detail = [error instanceof Error ? error.message : String(error),
      typeof stdout === "string" ? stdout.trim() : "", typeof stderr === "string" ? stderr.trim() : ""]
      .filter(Boolean).join("\n");
    throw new Error(detail);
  }
};

type Json = Record<string, any>;

/** How long one fyi line keeps counting up before a new window starts. */
const FYI_WINDOW_MS = 60 * 60 * 1000;

/** How long updates of one object coalesce after a judgment, before one re-judgment is owed. */
const LANE_COOLDOWN_MS = 5 * 60 * 1000;

/** How much of a Space folder's own guide reaches the Case, per file, in bytes. */
const WORKSPACE_GUIDE_BYTES = 800;

/**
 * Whether a directory's origin is the repository a message names. Both sides are reduced to their
 * last two path segments, so `git@host:group/project.git`, `https://host/group/project` and
 * `group/project` all compare equal; a host difference alone is not a different repository.
 */
function sameRepository(origin: string, expected: string): boolean {
  const tail = (value: string): string => value.trim().replace(/\.git$/i, "").replace(/\/+$/, "")
    .split(/[/:]/).filter(Boolean).slice(-2).join("/").toLowerCase();
  const left = tail(origin);
  return left.length > 0 && left === tail(expected);
}

export type WorkspaceConfig = { folder: string; name?: string };

export interface CollieServiceOptions {
  stateDir: string;
  configDir?: string;
  ruleset: Json;
  decide?: (job: Json) => Promise<Json> | Json;
  agent?: HerdrAgentOptions;
  now?: () => Date;
  rolePromptRef?: string;
  workspaces?: Record<string, WorkspaceConfig>;
  delivery?: { gitlab?: DeliveryRunner; github?: DeliveryRunner; im?: DeliveryRunner };
  coordinator?: { settings?: Json; settingsPath?: string; run?: CoordinatorRunner; timeoutMs?: number };
  collaboration?: CollaborationRegistry;
  settingsPath?: string;
  /** Where the Settings page's snapshot and write queue live. The window reads the standard
   * `~/.local/state/collie`, so a service started with another state dir must name that path here
   * for the Settings window to find them. Defaults to the state dir. */
  settingsFilesDir?: string;
  runtime?: { run?: RuntimeRunner };
  /** How a source is read; tests hand in their own fetch instead of the network. */
  poll?: { fetchItems?: Fetcher };
  check?: { fetch?: unknown };
}

const argValue = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

/** Drop `--name value` pairs: flags the service answers itself never reach the adapter. */
const withoutFlags = (args: string[], names: string[]): string[] => {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (names.includes(args[index])) { index += 1; continue; }
    out.push(args[index]);
  }
  return out;
};

const asMap = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : {});

const isoMs = (value: unknown): string => {
  const time = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time)) throw new Error(`invalid timestamp: ${String(value)}`);
  return new Date(time).toISOString();
};

export class CollieService {
  readonly ledger: Ledger;
  spaces: SpaceRegistry;
  spacesAt = 0;
  readonly ingress: Ingress;
  readonly stateDir: string;
  readonly configDir: string;
  readonly settingsFilesDir: string;
  /** Where the optional TCP ingress listens, once it has been started; null when it is not. */
  listener: { host: string; port: number } | null = null;
  #lastWrite: { at: number; ok: boolean; keys: string[]; error?: string } | null = null;
  #health: { at: number; value: Json | null } | null = null;
  readonly collaboration: CollaborationRegistry;
  readonly #options: CollieServiceOptions;
  readonly #tasks = new Map<string, Json>();

  constructor(options: CollieServiceOptions) {
    this.#options = options;
    this.stateDir = resolve(options.stateDir);
    this.configDir = resolve(options.configDir ?? join(homedir(), ".config", "collie"));
    // A Space is its id; several Spaces may share one folder. Collie's own workspaces.json is a
    // mirror of Herdr's Spaces, and an explicit option stands in for it.
    this.spaces = loadSpaceRegistry(this.configDir, options.workspaces as Record<string, Json> | undefined);
    this.spacesAt = 0;
    this.settingsFilesDir = resolve(options.settingsFilesDir ?? options.stateDir);
    mkdirSync(this.settingsFilesDir, { recursive: true });
    this.collaboration = options.collaboration ?? new CollaborationRegistry(this.configDir);
    mkdirSync(this.stateDir, { recursive: true });
    mkdirSync(this.configDir, { recursive: true });
    this.ledger = Ledger.open(join(this.stateDir, "ledger.json"));
    // queue.json is a projection, not an independent state file. Restore it on boot so a
    // deleted/stale projection never leaves the Inbox empty while the Ledger still has work.
    this.#projectQueue();
    this.ingress = new Ingress();
    const snapshotPath = join(this.stateDir, "ingress.json");
    if (existsSync(snapshotPath)) this.ingress.restore(JSON.parse(readFileSync(snapshotPath, "utf8")));
    this.#seedPolicy();
    // The Settings page reads this when the window cannot run the CLI; it is refreshed on every
    // tick and after every write. At boot it is seeded without the health probe, so starting the
    // service runs nothing but its own bookkeeping.
    void this.refreshSettingsSnapshot(false);
  }

  /** Everywhere's Coordinator runner and role runners, each with its layer and whether Everywhere
   * sets it: what the Settings page's Collaboration tab shows. */
  collaborationView(): Json {
    const settings = this.#taskSettings();
    const coordinatorFile = this.#coordinatorSettings();
    const ownCoordinator = asMap(asMap(coordinatorFile.everywhere).coordinator);
    const ownRoles = asMap(asMap(settings.everywhere).roles);
    const roles: Json = {};
    for (const role of this.collaboration.roleCatalog().roles) {
      roles[role.name] = {
        ...resolveRoleRunner(settings, {}, role.name),
        own: Object.keys(asMap(ownRoles[role.name])).length > 0,
      };
    }
    return {
      pushed_from: settings.pushed_from ?? null,
      coordinator: { ...resolveCoordinator(coordinatorFile, null), own: Object.keys(ownCoordinator).length > 0 },
      roles,
    };
  }

  /**
   * A token the page pasted: it lands in a 0700 queue file, the service moves it into the vault
   * and takes the file away. The value is never logged, returned or kept anywhere else.
   */
  #secretsError: { connection?: string; error: string } | null = null;

  /** A token posted to the API: kept in the vault, the connection points at it, checks refresh. */
  async writeSecret(input: { name?: string; value?: string; connection?: string }): Promise<Json> {
    const name = String(input.name ?? "");
    const value = String(input.value ?? "");
    const connectionName = String(input.connection ?? "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error("a secret needs a name of letters, digits, . _ or -");
    if (!value) throw new Error("a secret needs a value");
    if (connectionName && !loadIngressConfig(this.configDir).connections[connectionName]) {
      throw new Error(`no connection ${connectionName}`);
    }
    const home = process.env.COLLIE_SECRETS_HOME?.trim() || join(homedir(), ".local", "share", "collie", "secrets");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const vault = join(home, "vault.json");
    let secrets: Json = {};
    try { secrets = asMap(JSON.parse(readFileSync(vault, "utf8"))?.secrets); } catch { /* a new vault */ }
    const temporary = `${vault}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ secrets: { ...secrets, [name]: value } }), { mode: 0o600 });
    renameSync(temporary, vault);
    chmodSync(vault, 0o600);
    this.#secretsError = null;
    if (connectionName) await this.writeIngressConfig({ connection: connectionName, value: { token_ref: name } });
    return { ok: true, name };
  }


  /** What the last check said about each connection and each repository, kept for the page. */
  #checks: { connections: Record<string, ConnectionCheck>; repos: Record<string, Check> } = { connections: {}, repos: {} };
  #checking = false;
  #polling = false;
  #checksAt = 0;

  /** One call per connection and per repository, at most every five minutes. */
  async refreshChecks(force = false): Promise<void> {
    const now = (this.#options.now ?? (() => new Date()))();
    if (!force && now.getTime() - this.#checksAt < 300_000) return;
    this.#checksAt = now.getTime();
    let config;
    try { config = loadIngressConfig(this.configDir); } catch { return; }
    const connections: Record<string, ConnectionCheck> = {};
    for (const [name, connection] of Object.entries(config.connections)) {
      connections[name] = await checkConnection(connection, now, this.#options.check?.fetch as never);
    }
    const repos: Record<string, Check> = {};
    for (const [name, source] of Object.entries(config.sources)) {
      const connection = config.connections[source.connection ?? ""];
      const repo = (source.repos ?? [])[0];
      if (!connection || !repo) continue;
      repos[name] = await checkRepo(connection, repo, now, this.#options.check?.fetch as never);
    }
    this.#checks = { connections, repos };
  }

  /** Connections, sources and clients as the page shows them, with what polling has seen. */
  ingressView(): Json {
    try {
      const config = loadIngressConfig(this.configDir);
      return {
        connections: config.connections, sources: config.sources, apps: config.apps,
        legacy_clients: config.legacyClients, poll: config.poll, checks: this.#checks, secrets_error: this.#secretsError,
        activity: readActivity(this.stateDir), listener: this.listener,
      };
    } catch {
      return {
        connections: {}, sources: {}, apps: {}, legacy_clients: [], poll: {}, checks: { connections: {}, repos: {} },
        activity: { sources: {}, clients: {} }, listener: null,
      };
    }
  }

  /**
   * Every scope's resolved settings in one file, so a window that cannot run `collie settings`
   * still shows the values in force. Refreshed at boot, on every tick and after every write.
   */
  /** The same snapshot the page reads, over the API instead of the file. */
  settingsSnapshot(): Json {
    try {
      return JSON.parse(readFileSync(join(this.settingsFilesDir, "settings-snapshot.json"), "utf8"));
    } catch { return null; }
  }

  async refreshSettingsSnapshot(withHealth = true): Promise<void> {
    try {
      const workspace: Json = { everywhere: this.workspaceSettings() };
      // Every Space the page can pick, not only those that already have a layer of their own: a
      // Space that sets nothing still has values in force, and an empty editor for its own words.
      const scopes = [...new Set([...this.#taskStoreTargets(), ...this.spaces.keys()])].sort();
      for (const id of scopes) workspace[id] = this.workspaceSettings({ space: id });
      const machines = await this.machineSettings({ health: withHealth });
      const path = join(this.settingsFilesDir, "settings-snapshot.json");
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({
        at: Date.now(), workspace, machines, collaboration: this.collaborationView(), ingress: this.ingressView(), last_write: this.#lastWrite,
        // The cap the service enforces, so the page counts against the number that will refuse it.
        policy: { max: POLICY_MAX },
      }, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, path);
    } catch {
      // A snapshot that cannot be written leaves the last one in place.
    }
  }

  /**
   * Writes the page left for the service: one request or several, applied in order. What happened
   * to them is kept as the snapshot's `last_write`, so a refused write is something the page can
   * show instead of silently keeping the old value.
   */


  /** A role or playbook file's text, by its path: the page never opens it itself. */
  readDefinition(file: string): Json {
    const root = this.collaboration.configDir;
    const resolved = resolve(file);
    if (!resolved.startsWith(resolve(root) + "/")) throw new Error("a definition lives under the config directory");
    if (!/\.md$/.test(resolved)) throw new Error("a definition is a markdown file");
    try {
      return { file: resolved, text: readFileSync(resolved, "utf8") };
    } catch { return { file: resolved, text: null }; }
  }

  /** Settings writes role/playbook files, then asks the running service to read them again. */
  reloadCollaboration(): Json {
    this.collaboration.reload();
    return this.collaboration.snapshot();
  }

  #projectIngress(): void {
    const path = join(this.stateDir, "ingress.json");
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.ingress.snapshot()), { mode: 0o600 });
    renameSync(temporary, path);
  }

  #at(): string {
    return (this.#options.now ?? (() => new Date()))().toISOString();
  }

  #outcomePath(kind: "reply" | "commit" | "ticket", turnId: string): string {
    return join(this.stateDir, "outcomes", `${kind}-${createHash("sha256").update(turnId).digest("hex")}.json`);
  }

  #readOutcome(kind: "reply" | "commit" | "ticket", turnId: string): Json | null {
    try { return JSON.parse(readFileSync(this.#outcomePath(kind, turnId), "utf8")); }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }

  #writeOutcome(kind: "reply" | "commit" | "ticket", turnId: string, outcome: Json): void {
    const path = this.#outcomePath(kind, turnId);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(outcome), { mode: 0o600 });
    renameSync(temporary, path);
  }

  #bindLane(decision: Json, fallback?: string): void {
    let laneKey = decision.supersedes_ref ? this.ingress.laneForDecision(decision.supersedes_ref) : null;
    if (!laneKey && decision.run?.task_ref) {
      for (const candidate of [...this.ledger.decisions].reverse()) {
        if (candidate.id !== decision.id && candidate.run?.task_ref === decision.run.task_ref) {
          laneKey = this.ingress.laneForDecision(candidate.id);
          if (laneKey) break;
        }
      }
    }
    laneKey ??= fallback ?? null;
    if (laneKey) {
      try { this.ingress.bindDecision(laneKey, decision.id); }
      catch (error) {
        if (laneKey !== fallback || !(error instanceof Error) || !error.message.includes("unknown lane")) throw error;
      }
    }
  }

  #originInfo(fact: Json): Json | null {
    const sourceCase = this.ledger.cases.find((item) => item.id === fact.case_ref);
    const message = sourceCase?.message;
    if (!message) return null;
    return {
      kind: sourceCase.origin ?? fact.origin ?? "event",
      source: sourceCase.origin === "human" ? "chat" : message.source ?? "event",
      title: message.title ?? null,
      received_at: message.received_at ?? null,
      occurrences: message.occurrences ?? 1,
    };
  }

  #rememberTasks(groups: unknown, reconcile = false): void {
    if (!Array.isArray(groups)) return;
    // The store is the truth: a Task a store no longer reports is gone, and keeping it here put
    // removed Tasks in the Inbox and in queue.json forever. Only a store that reported is
    // reconciled: a folder the list says nothing about may be one it could not read, and its
    // Tasks must stay until a list does report them.
    const reported = new Map<string, Set<string>>();
    for (const group of groups) {
      const folder = typeof group?.folder === "string" ? group.folder : null;
      const refs = new Set<string>();
      for (const task of Array.isArray(group?.tasks) ? group.tasks : []) {
        // A list reports the store's folder once, on the group; a Task inherits it.
        if (typeof task?.ref === "string") {
          refs.add(task.ref);
          this.#tasks.set(task.ref, { ...structuredClone(task), folder: task.folder ?? folder ?? null });
        }
      }
      if (folder) reported.set(folder, refs);
    }
    if (!reconcile || groups.length === 0) return;
    // A list that reports nothing is not evidence: it may have failed, and the Tasks this process
    // just spawned must stay actionable. Only a list that reported stores is trusted to remove.
    const unreported = new Set<string>();
    for (const [ref, task] of [...this.#tasks]) {
      const folder = String(task.folder ?? "");
      const refs = reported.get(folder);
      if (refs) {
        if (!refs.has(ref)) this.#tasks.delete(ref);
      } else if (folder) {
        unreported.add(folder);
      }
    }
    if (!unreported.size) return;
    // A folder the list does not report is gone when no store file declares it any more: that is
    // how a deleted store stops showing its Tasks. A store that still exists but could not be
    // read keeps them.
    const declared = this.#storeFolders();
    for (const [ref, task] of [...this.#tasks]) {
      const folder = String(task.folder ?? "");
      if (unreported.has(folder) && !declared.has(folder)) this.#tasks.delete(ref);
    }
  }

  /** Every folder a store file in the task-store directory still declares. */
  #storeFolders(): Set<string> {
    const directory = process.env.COLLIE_TASK_STORE?.trim() || join(homedir(), ".local", "share", "collie", "tasks");
    const folders = new Set<string>();
    let names: string[] = [];
    try { names = readdirSync(directory); } catch { return folders; }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const data = JSON.parse(readFileSync(join(directory, name), "utf8"));
        const folder = data?.folder ?? (Array.isArray(data) ? data[0]?.folder : null);
        if (typeof folder === "string" && folder) folders.add(folder);
      } catch { /* a file that is not a store */ }
    }
    return folders;
  }

  #queueFacts(): Json {
    const requests = this.ledger.pendingRequests(this.#at());
    const superseded = new Set(this.ledger.decisions.map((decision) => decision.supersedes_ref).filter(Boolean));
    const approvalDecisions = new Set(requests.map((request) => request.action_ref?.split(":")[0]).filter(Boolean));
    const decisions = this.ledger.decisions
      .filter((decision) => !superseded.has(decision.id) && (decision.run?.task_ref || approvalDecisions.has(decision.id))
        && !(decision.actions.length && decision.actions.every((action: Json) => action.kind === "noop")))
      .map((decision) => ({ ...decision, origin_info: this.#originInfo(decision) }));
    return {
      tasks: [...this.#tasks.values()].map((task) => structuredClone(task)),
      decisions,
      requests: requests.map((request) => ({ ...request, origin_info: this.#originInfo(request) })),
    };
  }

  #projectQueue(groups?: unknown, reconcile = false): void {
    this.#rememberTasks(groups, reconcile);
    const path = join(this.stateDir, "queue.json");
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.#queueFacts()), { mode: 0o600 });
    renameSync(temporary, path);
  }

  #notify(id: string, title: string, body: string, space: string | null, kind: "task" | "request"): void {
    const notify = resolveNotify(this.#taskSettings(), { space });
    // This device shows nothing at all when its alerts are off.
    if (notify.alerts.value === false) return;
    // A Task always alerts; what the Space's Coordinator pushes follows its Notify level.
    if (kind === "request" && notify.level.value === "off") return;
    const directory = join(this.stateDir, "notifications");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `${id}.json`);
    if (existsSync(path)) return;
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ id, title, body }), { mode: 0o600 });
    renameSync(temporary, path);
  }

  /**
   * An fyi notification is not a Request: it is aggregated per source + object inside a window, so
   * a stream of irrelevant objects counts up in one line instead of piling up. `needs you` stays
   * one notification per Request. The window lives outside `notifications/`, which the Inbox
   * consumes and deletes, so the count survives being read.
   */
  #notifyFyi(source: string, objectKey: string, title: string, body: string, space: string | null, at: string): void {
    const notify = resolveNotify(this.#taskSettings(), { space });
    if (notify.alerts.value === false) return;
    const id = `fyi-${createHash("sha256").update(`${source}:${objectKey}`).digest("hex").slice(0, 16)}`;
    const windows = join(this.stateDir, "fyi");
    mkdirSync(windows, { recursive: true });
    const windowPath = join(windows, `${id}.json`);
    let previous: Json | null = null;
    try { previous = JSON.parse(readFileSync(windowPath, "utf8")); } catch {}
    const withinWindow = previous !== null && Date.parse(at) - Date.parse(String(previous.last_seen)) <= FYI_WINDOW_MS;
    const record = withinWindow
      ? { ...previous, count: Number(previous!.count ?? 1) + 1, last_seen: at }
      : { id, title, count: 1, first_seen: at, last_seen: at };
    const temporary = `${windowPath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    renameSync(temporary, windowPath);

    const directory = join(this.stateDir, "notifications");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `${id}.json`);
    const shown = `${body}（${record.count} 次，${record.first_seen} 起）`;
    const notification = `${path}.${process.pid}.tmp`;
    writeFileSync(notification, JSON.stringify({ id, title, body: shown, count: record.count, first_seen: record.first_seen, last_seen: record.last_seen }), { mode: 0o600 });
    renameSync(notification, path);
  }

  #notifyNewTask(decision: Json): void {
    const origin = this.#originInfo(decision);
    const source = origin?.kind === "human" ? "Chat" : origin?.source ?? "Event";
    const title = origin?.title ?? decision.why ?? decision.run?.task_ref ?? decision.id;
    this.#notify(decision.id, "New ticket", `${source} · ${title}`, decision.space ?? null, "task");
  }

  #notifyResult(result: CoordinatorResult): void {
    if (result.request && this.ledger.pendingRequests(this.#at()).some((request) => request.request_id === result.request?.request_id)) {
      this.#notify(result.request.request_id, "Needs your reply", result.request.prompt, result.request.space ?? null, "request");
    }
  }

  /** The repository directory a Task runs in: the one the Decision or ticket names, else the
   * Space's own folder. A Space's folder is taken as configured; a directory someone named has
   * to exist. */
  #repoDir(space: string, repodir?: string): string {
    const entry = this.spaces.get(space);
    if (!entry?.folder) throw new Error(`no driver workspace configured for space ${space}`);
    if (repodir === undefined) return entry.folder;
    assertRepodir(repodir);
    const target = resolve(repodir.replace(/^~\//, `${homedir()}/`));
    if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(`no repository directory at ${target}`);
    return target;
  }

  /** Every Space Collie knows, so a caller can pick the right id instead of guessing one. */
  spaceList(): Json[] {
    return spaceList(this.spaces);
  }

  /**
   * Keep Collie's own workspaces.json current from Herdr's core API (`hc connect` +
   * `doc.get("herdr-app")`). Collie reads its own config and no Herdr file; when the API cannot
   * be reached the file stands as it is, and an empty one makes every lookup say so.
   */
  async refreshSpaces(): Promise<boolean> {
    const list = await herdrSpaces();
    if (!list) return false;
    const changed = writeSpaces(this.configDir, list);
    if (changed) this.spaces = loadSpaceRegistry(this.configDir, this.#options.workspaces as Record<string, Json> | undefined);
    return changed;
  }

  /** The generic intake. A Space is required: an event that names none is refused, and the
   * person is told which event it was, because nothing may be filed under a Space by default. */
  intake(input: Json): Json {
    try {
      return intakeEvent(input, this.stateDir);
    } catch (error) {
      if (String(error instanceof Error ? error.message : error).includes("requires space")) this.#notifyUnattributed(input);
      throw error;
    }
  }

  #notifyUnattributed(input: Json): void {
    const source = String(input.source ?? "external");
    const key = String(input.native_id ?? input.key ?? input.subject ?? "unknown");
    const id = `unattributed-${createHash("sha256").update(`${source}:${key}`).digest("hex").slice(0, 16)}`;
    this.#notify(id, "事件没有 space 归属", `${source} · ${String(input.event ?? input.type ?? "event")} · ${String(input.subject ?? key)}`, null, "task");
  }

  /** The rules a source declares in sources.json, by the name its Messages carry. One owner: a
   * fresh Message and an owed re-judgment are refused by the same rules. */
  #rulesFor(source: string): RelevanceRules | undefined {
    const declared = loadIngressConfig(this.configDir).sources[source];
    if (!declared) return undefined;
    return {
      ...(declared.include ? { include: declared.include } : {}),
      ...(declared.exclude ? { exclude: declared.exclude } : {}),
    };
  }

  /** A source's own rules refused this Message: no Case, the lane closes with a cooldown so the
   * object's later updates coalesce into one re-judgment, and the person is told once, counted
   * up, never asked. `opened` is false when the lane was already open for a judgment in flight. */
  #dismiss(message: Json, reason: string, laneKey: string, space: string | null, at: string, opened: boolean): void {
    const source = String(message.source ?? "event");
    if (opened) this.ingress.completeLane(laneKey, at, LANE_COOLDOWN_MS);
    this.#notifyFyi(source, String(message.merge?.object_key ?? laneKey), "不处理这条消息", `${source} · ${reason}`, space, at);
  }

  /** The one event boundary: the pipeline judges the Message, the service records and executes.
   * `rules` is what a caller already resolved; by default the source's own declaration applies. */
  async handleEvent(event: Json, rules?: RelevanceRules): Promise<{ status: string; event: Json; results: CoordinatorResult[] }> {
    const verdict = judge(event, (message) => this.ingress.ingest(message), { rules: rules ?? this.#rulesFor(String(event.source ?? "")) });
    if (verdict.stage === "validate") throw new Error(verdict.reasons.join("; "));
    this.ledger.append("event", verdict.message);
    this.#projectIngress();
    this.#projectQueue();
    const results: CoordinatorResult[] = [];
    const at = this.#at();
    if (verdict.stage === "relevance") {
      this.#dismiss(verdict.message, verdict.reason, verdict.laneKey, verdict.message.space_candidates?.[0] ?? null, at, verdict.opened);
      this.#projectIngress();
    } else if (verdict.stage === "lane" && verdict.verdict === "duplicate") {
      if (verdict.drift) {
        this.#notifyFyi(verdict.message.source, verdict.message.merge.object_key, "同一版本的内容变了",
          `${verdict.message.source} · ${verdict.message.merge.object_key} 的正文与第一次投递不同；第一次的正文仍然有效`,
          verdict.message.space_candidates?.[0] ?? null, at);
      }
    } else if (verdict.stage !== "lane" || verdict.verdict === "recorded") {
      const result = await this.#dispatch(verdict.dispatch, verdict);
      // A covered object produces no judgment at all: only judgments are reported.
      if (result.decision || result.request || result.message || result.dismissed) results.push(result);
    }
    this.#projectQueue();
    return { status: verdict.stage === "lane" ? verdict.verdict : verdict.stage === "relevance" ? "dismissed" : "accepted", event: verdict.message, results };
  }

  async process(event: Json): Promise<CoordinatorResult[]> {
    return (await this.handleEvent(event)).results;
  }

  ticketShow(input: { decision?: string; ticket?: string }): Json {
    const decision = this.ledger.decisions.findLast((item) =>
      (input.decision && item.id === input.decision)
      || (input.ticket && item.run?.task_ref === input.ticket));
    if (!decision) throw new Error(`no decision for ${input.decision ?? input.ticket}`);
    const taskRef = decision.run?.task_ref ?? null;
    const receipt = taskRef ? this.ledger.receipts.findLast((item) => item.task?.id === taskRef) : null;
    return {
      decision_id: decision.id, space: decision.space,
      ticket_ref: taskRef, task_ref: taskRef,
      task_state: this.#tasks.get(taskRef)?.state ?? receipt?.task?.state ?? null,
      repodir: decision.repodir ?? null, playbook: decision.playbook?.name ?? null,
      kind: decision.run?.kind ?? "build", why: decision.why,
      decided_by: decision.decided_by, decided_at: decision.decided_at,
    };
  }

  async inboxSnapshot(): Promise<Json> {
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    // A queued Task's reason is its store's max_running, so the Inbox read is handed every
    // store's resolved values too.
    const groups = await run(["list", "--all", "--json", "--slim", "--task-store",
      JSON.stringify(taskStoreForProcess(this.#taskSettings(), this.#taskStoreTargets()))]);
    // The only full list: every store this machine has. It is the one view allowed to remove.
    this.#projectQueue(groups, true);
    const queue = this.#queueFacts();
    return {
      ...queue,
      task_groups: groups,
      receipts: this.receiptList(),
      deliveries: this.ledger.deliveries,
      decision_history: this.ledger.history("decision"),
      replies: this.ledger.messages.filter((message) => message.type === "human.reply"),
    };
  }

  receiptList(task?: string): Json[] {
    const ref = task?.toUpperCase();
    return this.ledger.receipts
      .map((receipt, index) => ({ ...receipt, number: index + 1 }))
      .filter((receipt) => !ref || String(receipt.task?.id ?? "").toUpperCase() === ref)
      .sort((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at));
  }

  receiptShow(id: string): Json {
    const index = this.ledger.receipts.findIndex((item) => item.id === id);
    if (index < 0) throw new Error(`unknown receipt: ${id}`);
    return { ...this.ledger.receipts[index], number: index + 1 };
  }

  async #runtimeJson(file: string, args: string[]): Promise<Json> {
    const run = this.#options.runtime?.run ?? defaultRuntimeRunner;
    return JSON.parse(await run(file, args) || "{}");
  }

  async status(): Promise<Json> {
    const [core, app, listed] = await Promise.all([
      this.#runtimeJson("hc", ["server", "status"]).catch(() => null),
      this.#runtimeJson("herdr-app", ["status"]).catch(() => null),
      this.#runtimeJson("hc", ["ls", "--json"]).catch(() => ({ terminals: [] })),
    ]);
    const coordinators = (listed?.terminals ?? []).filter((terminal: Json) => {
      const labels = terminal.labels ?? {};
      return labels["herdr.role"] === "coordinator" || labels["herdr.inbox"] === "true";
    }).map((terminal: Json) => {
      const labels = terminal.labels ?? {};
      return { address: terminal.address, state: terminal.state, space: labels["herdr.coordinator.space"] ?? labels["herdr.space"] };
    });
    return {
      root: this.stateDir,
      service: { running: true, pid: process.pid, state_dir: this.stateDir },
      core, app, coordinators,
    };
  }


  /** Event status for ingress clients: the durable Event and every Decision it produced. */
  eventStatus(eventId: string): Json | null {
    const event = this.ledger.events.find((item) => item.id === eventId);
    if (!event) return null;
    const key = `${event.source}:${event.key}`;
    const decisions = this.ledger.decisions.filter((item) => item.event_ref === event.id || item.key === key);
    return { event, decisions };
  }

  /**
   * The first start fills Everywhere with Collie's own policy, so a fresh install has standing
   * instructions in force. It happens once: after that an emptied Everywhere stays empty, and
   * Reset is how Collie's own comes back.
   */
  #seedPolicy(): void {
    const marker = join(this.stateDir, "policy-initialized");
    if (existsSync(marker)) return;
    const settings = this.#taskSettings();
    const own = (settings.everywhere as Json | undefined)?.policy;
    if (typeof own !== "string" || own === "") {
      this.#writeJson(this.#settingsPath(), setPolicy(settings, { layer: "everywhere", space: null, machine: null }, DEFAULT_POLICY));
    }
    writeFileSync(marker, new Date().toISOString());
  }

  #policy(space: string): string {
    // What this Space runs on: its own policy, else Everywhere's — which may be nothing at all.
    return resolvePolicy(this.#taskSettings(), { space: space || null }).value.slice(0, POLICY_MAX);
  }

  /**
   * The Space folder's own instructions, read from its root and nowhere else: this is how a Space
   * that holds several repositories says where each one lives. A repository a message names, and
   * anything an attachment points at, stays data and is never read as instruction.
   */
  #workspaceGuide(space: string): { path: string; text: string }[] {
    const folder = this.spaces.get(space)?.folder;
    if (!folder) return [];
    const guide: { path: string; text: string }[] = [];
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(folder, name);
      try {
        // Budgeted in bytes, not characters: a CJK guide at 1200 characters is ~3.6 KB and would
        // push the queue, the active Tasks and the policy out of the 4 KB Case. A character cut in
        // half decodes to U+FFFD at the very end, which is a fair price for a bound.
        const cut = readFileSync(path).subarray(0, WORKSPACE_GUIDE_BYTES);
        guide.push({ path, text: new TextDecoder().decode(cut) });
      } catch {}
    }
    return guide;
  }

  #coordinatorSettings(): Json {
    if (this.#options.coordinator?.settingsPath && existsSync(this.#options.coordinator.settingsPath)) {
      return JSON.parse(readFileSync(this.#options.coordinator.settingsPath, "utf8"));
    }
    return this.#options.coordinator?.settings ?? {};
  }

  #taskSettings(): Json {
    const path = this.#options.settingsPath ?? join(this.configDir, "settings.json");
    try {
      const settings = JSON.parse(readFileSync(path, "utf8"));
      return settings && typeof settings === "object" ? settings : {};
    } catch { return {}; }
  }

  #settingsPath(): string {
    return this.#options.settingsPath ?? join(this.configDir, "settings.json");
  }

  #coordinatorPath(): string {
    return this.#options.coordinator?.settingsPath ?? join(this.configDir, "coordinator.json");
  }

  #writeJson(path: string, value: Json): void {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  }

  /**
   * What one scope runs on, read through the one resolver: every task-store key with the value in
   * force, the layer it came from, and whether the picked scope sets it itself. No space names
   * Everywhere. The page never reads settings.json itself.
   */
  workspaceSettings(input: { space?: string; machine?: string } = {}): Json {
    const space = input.space ?? null;
    const settings = this.#taskSettings();
    const target = { space, machine: input.machine ?? null };
    const tasks = resolveTaskStore(settings, target);
    const notify = resolveNotify(settings, target);
    const layer = layerObject(settings, { layer: space ? "space" : "everywhere", space, machine: input.machine ?? null });
    const ownTasks = layer.tasks && typeof layer.tasks === "object" ? layer.tasks as Json : {};
    const ownNotify = layer.notify && typeof layer.notify === "object" ? layer.notify as Json : {};
    const withOwn = (resolved: Json, own: Json, keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, {
      ...resolved[key],
      own: own[key] !== undefined && own[key] !== null,
    }]));
    return {
      scope: space ? "space" : "everywhere",
      space,
      machine: machineKey(settings, input.machine ?? null),
      pushed_from: settings.pushed_from ?? null,
      tasks: withOwn(tasks, ownTasks, TASK_STORE_KEYS),
      notify: withOwn(notify, ownNotify, NOTIFY_KEYS),
      policy: {
        // `value` is what the Coordinator reads for this scope; `own_text` is what this layer
        // itself sets, which is what a Space's editor holds (empty means it inherits); `preset` is
        // Collie's own policy, which Everywhere's Reset puts back.
        ...resolvePolicy(settings, target),
        own: typeof layer.policy === "string" && layer.policy !== "",
        own_text: typeof layer.policy === "string" ? layer.policy : "",
        preset: DEFAULT_POLICY,
      },
    };
  }

  /**
   * One machine's rows: Everywhere's `machine`, then that machine's own, plus what the machine
   * reports about itself. No Space is a layer here, so the page says so instead of offering one.
   */
  async machineSettings(input: { machine?: string; health?: boolean } = {}): Promise<Json> {
    const settings = this.#taskSettings();
    const machine = input.machine ?? null;
    const limits = resolveMachine(settings, machine);
    const layer = layerObject(settings, { layer: machine ? "machine" : "everywhere", machine });
    const own = layer.machine && typeof layer.machine === "object" ? layer.machine as Json : {};
    return {
      scope: machine ? "machine" : "everywhere",
      machine,
      limits: Object.fromEntries(MACHINE_KEYS.map((key) => [key, {
        ...limits[key],
        own: own[key] !== undefined && own[key] !== null,
      }])),
      pushed_from: settings.pushed_from ?? null,
      health: input.health === false ? null : await this.#machineHealth(),
    };
  }

  /** The vendored machine module reads this machine's CPU, memory and disks and prints them as
   * JSON; nothing here is stored. */
  async #machineHealth(): Promise<Json | null> {
    const now = Date.now();
    if (this.#health && now - this.#health.at < 30_000) return this.#health.value;
    const script = [
      resolve(new URL("../vendor/herdr-task/herdr_task/machine.py", import.meta.url).pathname),
      join(homedir(), ".local", "share", "collie", "vendor", "herdr-task", "herdr_task", "machine.py"),
    ].find((path) => existsSync(path));
    if (!script) return null;
    const run = this.#options.runtime?.run ?? defaultRuntimeRunner;
    try {
      // The module reads memory with sysctl, which lives in /usr/sbin: a service PATH that stops
      // at /usr/bin would report 0 bytes.
      const parsed = JSON.parse((await run("python3", [script], {
        env: { PATH: `${process.env.PATH ?? ""}:/usr/sbin:/sbin` },
      })) || "{}");
      this.#health = { at: now, value: parsed.health ?? null };
      return this.#health.value;
    } catch {
      this.#health = { at: now, value: null };
      return null;
    }
  }

  /** Ingress sources and clients live in sources.json: the page sends one named entry it changed
   * (null removes it) and the service merges just that entry, so a change made meanwhile is not
   * overwritten by a map the page read earlier. */
  async writeIngressConfig(input: { connection?: string; source?: string; app?: string; value?: Json | null; every?: string }): Promise<Json> {
    const path = join(this.configDir, "sources.json");
    let current: Json = {};
    try {
      current = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      // No file yet, or one that is not JSON: it starts empty.
    }
    const next: Json = {
      ...current,
      connections: { ...asMap(current.connections) },
      sources: { ...asMap(current.sources) },
      apps: { ...asMap(current.apps) },
    };
    this.#checksAt = 0;
    if (typeof input.every === "string") {
      // The pace every source is read at: one value, above the sources.
      next.poll = { ...asMap(current.poll), every: input.every };
    }
    if (input.app !== undefined) {
      // An app's key is hashed on the way in: the file keeps a hash and a prefix, never the key.
      const name = input.app;
      if (input.value === null || input.value === undefined) delete next.apps[name];
      else {
        const { key, ...rest } = input.value as Json;
        const value: Json = { ...(next.apps[name] ?? {}), ...rest };
        if (typeof key === "string" && key) {
          if (!APP_KEY_PATTERN.test(key)) throw new Error("invalid app key");
          value.key_sha256 = keyHash(key);
          value.key_prefix = key.slice(0, 16);
        }
        next.apps[name] = value;
      }
    } else {
      const group = input.connection !== undefined ? next.connections : input.source !== undefined ? next.sources : null;
      const name = input.connection ?? input.source;
      if (group && name) {
        if (input.value === null || input.value === undefined) delete group[name];
        // A partial update keeps what it does not name: writing a connection must not drop its
        // token_ref, and writing a source must not drop its repositories.
        else group[name] = { ...(group[name] ?? {}), ...(input.value as Json) };
      }
    }
    this.#writeJson(path, next);
    // The person who just saved is waiting: check and refresh before this answers, so the page's
    // next read is current. Nothing waits for a tick.
    await this.refreshChecks(true);
    await this.refreshSettingsSnapshot();
    return next;
  }

  /**
   * Read every source that is due, or the one named. Nothing is remembered between polls except
   * the counts the page shows: a repeated object is dropped by Ingress on `source + key`, so a
   * missed poll heals itself on the next one.
   */
  async pollSources(force?: string): Promise<Json> {
    const config = loadIngressConfig(this.configDir);
    const activity = readActivity(this.stateDir);
    const state = activity.sources;
    const now = (this.#options.now ?? (() => new Date()))();
    const polled: Json = {};
    for (const [name, source] of Object.entries(config.sources)) {
      if (source.enabled === false) continue;
      if (force && force !== name) continue;
      const record = state[name] ?? emptySourceActivity();
      const due = now.getTime() - (record.last_polled_at ? Date.parse(record.last_polled_at) : 0) >= parseEvery(config.poll?.every);
      if (!force && !due) continue;
      record.last_polled_at = now.toISOString();
      const connection = config.connections[source.connection ?? ""];
      const token = connection ? credentialOf(connection) : "";
      if (!connection || connection.enabled === false || !token) {
        record.last_error = !connection || connection.enabled === false
          ? `source names no enabled connection (${source.connection ?? "none"})`
          : `connection ${source.connection} has no token in the vault (token_ref)`;
        state[name] = record;
        polled[name] = { error: record.last_error };
        continue;
      }
      const result = await pollSource({
        connection, source, token, stateDir: this.stateDir, now, every: config.poll?.every,
        fetchItems: this.#options.poll?.fetchItems, name,
      });
      for (const repo of result.refused) {
        this.#notifyUnattributed({ source: connection.provider ?? "gitlab", subject: repo, type: "poll.refused" });
      }
      const seen = new Map(result.remembered.map((sighting) => [sighting.objectId, sighting]));
      const accepted: Sighting[] = [];
      for (const event of result.events) {
        try {
          const outcome = await this.handleEvent(event);
          countActivity(record, outcome.status);
          record.last_event_at = event.received_at;
          // Remembered only once the pipeline has taken the Message: a judgment that threw must
          // not make the next poll report this object as unchanged.
          const sighting = seen.get(event.object.id);
          if (sighting) accepted.push(sighting);
        } catch (error) {
          result.errors.push(`${event.key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const rememberedState = readPollState(this.stateDir, name);
      rememberSightings(rememberedState, accepted);
      writePollState(this.stateDir, name, rememberedState);
      record.counts.refused += result.refused.length;
      record.last_error = result.errors.length ? result.errors.join("; ").slice(0, 500) : null;
      state[name] = record;
      polled[name] = { events: result.events.length, refused: result.refused.length, errors: result.errors };
    }
    writeActivity(this.stateDir, activity);
    // The page reads the snapshot: a poll that just ran must show up there without waiting.
    await this.refreshSettingsSnapshot();
    return { polled };
  }

  /** What one native client did, for the Push page: counts, the last event and the last refusal. */
  recordAppActivity(name: string, status: string, error: string | null = null): void {
    const activity = readActivity(this.stateDir);
    const record = activity.clients[name] ?? emptyClientActivity();
    countActivity(record, status);
    record.last_event_at = this.#at();
    record.last_error = error;
    activity.clients[name] = record;
    writeActivity(this.stateDir, activity);
  }

  /** Mint an app key. The plaintext is returned once; only its hash and prefix are kept. */
  async createApp(input: { name?: string; space?: string; key?: string }): Json {
    const name = String(input.name ?? "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error("invalid app name");
    const space = String(input.space ?? "").trim();
    if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space)) throw new Error("an app names the Space it may file into");
    if (loadIngressConfig(this.configDir).apps[name]) throw new Error(`app ${name} already exists`);
    const key = input.key ?? `collie_sk_${randomBytes(24).toString("base64url")}`;
    await this.writeIngressConfig({ app: name, value: { key, space } });
    return { app: name, space, key, key_prefix: key.slice(0, 16) };
  }

  async rotateApp(name: unknown): Json {
    const app = String(name ?? "").trim();
    const config = loadIngressConfig(this.configDir);
    if (!config.apps[app]) throw new Error(`unknown app ${app}`);
    const key = `collie_sk_${randomBytes(24).toString("base64url")}`;
    await this.writeIngressConfig({ app, value: { key } });
    return { app, key, key_prefix: key.slice(0, 16) };
  }

  async removeApp(name: unknown): Json {
    const app = String(name ?? "").trim();
    if (!loadIngressConfig(this.configDir).apps[app]) throw new Error(`unknown app ${app}`);
    await this.writeIngressConfig({ app, value: null });
    return { app, removed: true };
  }

  appList(): Json {
    const config = loadIngressConfig(this.configDir);
    const activity = readActivity(this.stateDir).clients;
    return {
      apps: Object.entries(config.apps).map(([name, app]) => ({
        name, key_prefix: app.key_prefix ?? null, space: app.space ?? null, enabled: app.enabled !== false,
        activity: activity[name] ?? null,
      })),
      legacy_clients: config.legacyClients,
    };
  }

  /**
   * Set or clear one setting at one layer. A null value deletes the key, so the field inherits
   * again. Writes are refused on a copy pushed from another machine and for a Space on a remote
   * machine: the settings file belongs to the machine whose window set it.
   */
  async writeWorkspaceSetting(input: {
    file?: string; layer: string; space?: string; machine?: string;
    kind: string; role?: string; key?: string; value?: unknown;
    source?: string; client?: string;
  }): Json {
    // Ingress connections, sources and clients are not layered: they are one file's three maps.
    if (input.kind === "ingress") return await this.writeIngressConfig(input as { connection?: string; source?: string; app?: string; value?: Json | null; every?: string });
    const layer = input.layer as "everywhere" | "machine" | "space";
    if (!["everywhere", "machine", "space"].includes(layer)) throw new Error(`unknown layer: ${input.layer}`);
    const where = { layer, space: input.space ?? null, machine: input.machine ?? null };
    const readBack = { space: layer === "space" ? where.space ?? undefined : undefined };
    if (input.machine && input.machine !== machineKey(this.#taskSettings())) {
      throw new Error(`${input.machine} is another machine: its settings are changed where its window is.`);
    }
    const settings = this.#taskSettings();
    if (isPushedCopy(settings)) {
      throw new Error("This machine's settings are a copy pushed from the machine whose window sets them: change them there.");
    }
    if (input.file === "coordinator") {
      if (!input.key) throw new Error("a coordinator setting needs a key");
      const next = setCoordinatorRunner(this.#coordinatorSettings(), where, normalizeCoordinatorRunner({ [input.key]: input.value ?? null }));
      this.#writeJson(this.#coordinatorPath(), next);
      void this.refreshSettingsSnapshot();
      return this.workspaceSettings(readBack);
    }
    if (input.kind === "task") {
      if (!input.key || !TASK_STORE_KEYS.includes(input.key as never)) throw new Error(`unknown task setting: ${input.key}`);
      this.#writeJson(this.#settingsPath(), setTaskStoreKey(settings, where, input.key as never, input.value ?? null));
    } else if (input.kind === "notify") {
      if (!input.key || !NOTIFY_KEYS.includes(input.key as never)) throw new Error(`unknown notify setting: ${input.key}`);
      this.#writeJson(this.#settingsPath(), setNotifyKey(settings, where, input.key as never, input.value ?? null));
    } else if (input.kind === "machine") {
      if (!input.key || !MACHINE_KEYS.includes(input.key as never)) throw new Error(`unknown machine setting: ${input.key}`);
      this.#writeJson(this.#settingsPath(), setMachineKey(settings, where, input.key as never, input.value ?? null));
      void this.refreshSettingsSnapshot();
      return this.machineSettings({ machine: layer === "machine" ? where.machine ?? undefined : undefined });
    } else if (input.kind === "role") {
      if (!input.role) throw new Error("a role setting needs a role");
      this.#writeJson(this.#settingsPath(), setRoleRunner(settings, where, input.role, { [input.key ?? ""]: input.value ?? null }));
    } else if (input.kind === "policy") {
      // The Coordinator's standing instructions for this scope; an empty text deletes them.
      this.#writeJson(this.#settingsPath(), setPolicy(settings, where, input.value ?? null));
    } else {
      throw new Error(`unknown setting kind: ${input.kind}`);
    }
    void this.refreshSettingsSnapshot();
    return this.workspaceSettings(readBack);
  }

  #coordinatorPrompt(): string {
    const prompt = this.#options.rolePromptRef ?? this.collaboration.roles.get("coordinator")?.prompt;
    if (!prompt) throw new Error("coordinator role prompt is not installed");
    return prompt;
  }

  async #coordinate(dispatch: Dispatch, options: CoordinateOptions): Promise<CoordinatorResult> {
    const tasks = await herdrTaskSnapshot(dispatch.space ?? "", {
      ...(this.#options.agent?.run ? { run: this.#options.agent.run } : {}),
      ...(this.#options.now ? { now: this.#options.now } : {}),
    });
    this.#rememberTasks([{ tasks: tasks.active }]);
    return coordinate(dispatch, {
      rolePromptRef: this.#coordinatorPrompt(), ...options,
      running: tasks.running, activeTasks: tasks.active,
      taskObjects: loadObjects(this.stateDir),
      workspaceGuide: this.#workspaceGuide(dispatch.space ?? ""),
    });
  }

  async #recoverTaskDecision(decision: Json): Promise<Json> {
    const taskRef = decision.run?.task_ref;
    if (typeof taskRef !== "string" || !taskRef) throw new Error("recovery requires Decision.run.task_ref");
    const folder = await this.#taskFolder(decision);
    const persistedReceipt = this.ledger.receipts.findLast((item) => item.decision_ref === decision.id);
    if (persistedReceipt) {
      const completed = await this.acceptReceipt(decision.id, persistedReceipt, folder);
      return completed.decision ?? decision;
    }
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    const current = await run(["show", taskRef, "--folder", folder, "--json"]);
    const stopped = current.state === "running"
      && ((current.status === "needs" && current.needs === "stopped") || current.status === "stopped");
    if (current.state === "todo" || stopped) await this.#taskCommand(decision, "start", undefined, folder);
    const receipt = await waitForHerdrReceipt({
      ref: taskRef, folder, space: decision.space,
      previousState: "running",
    }, decision, this.#options.agent);
    const completed = await this.acceptReceipt(decision.id, receipt, folder);
    return completed.decision ?? decision;
  }

  async #executeSpawn(decision: Json, dispatch: Dispatch, folder: string): Promise<Json> {
    const spawns = decision.actions.filter((action: Json) => action.kind === "spawn_task");
    if (!spawns.length) return decision;
    if (spawns.length !== 1) throw new Error("M1 executes exactly one spawn_task per decision");
    const existing = this.ledger.decisions.findLast((item) => item.supersedes_ref === decision.id && item.run?.task_ref);
    if (existing) {
      this.#bindLane(existing);
      return this.#recoverTaskDecision(existing);
    }
    const workspace = this.spaces.get(decision.space);
    if (!workspace) throw new Error(`no driver workspace configured for space ${decision.space}`);
    const playbook = decision.playbook?.name ? this.collaboration.playbook(decision.playbook.name) : null;
    const driver = this.collaboration.roles.get("driver");
    const driverPrompt = driver?.prompt ? readFileSync(driver.prompt, "utf8") : undefined;
    // One resolver for this Space: the task-store keys go to the adapter as explicit arguments,
    // the role runners go into the brief's Role catalog. A Project names the folder, not a layer.
    const target = { space: decision.space };
    const settings = this.#taskSettings();
    const taskStore = taskStoreValues(settings, target);
    const roleCatalog = this.collaboration.roleCatalog();
    for (const role of roleCatalog.roles) {
      const runner = resolveRoleRunner(settings, target, role.name).value;
      if (Object.keys(runner).length) (role as Json).runner = runner;
    }
    const skillPath = join(this.configDir, "skills", "cli", "SKILL.md");
    const cliSkill = existsSync(skillPath) ? readFileSync(skillPath, "utf8") : undefined;
    const brief = renderBrief(dispatch, decision, join(this.stateDir, "briefs"), folder, playbook ?? undefined, driverPrompt, roleCatalog, cliSkill);
    // Rendering changes only the payload sent to the Task adapter; the persisted Decision stays immutable.
    const effective = {
      ...decision,
      actions: decision.actions.map((action: Json) => action.kind === "spawn_task"
        ? { ...action, spawn: { ...action.spawn, brief_ref: brief } }
        : action),
    };
    const driverProfile = resolveRoleRunner(settings, target, "driver").value;
    const rule = {
      to: {
        kind: "herdr_task", space: decision.space,
        ...(playbook ? { playbook: { name: playbook.name, version: playbook.version } } : {}),
        cwd: { path: folder, kind: "git" },
        // Resolved here, by exact space id: the adapter reads none of these itself.
        task_store: taskStore,
      },
      agent: {
        ...(driverProfile.agent ? { cli: driverProfile.agent } : {}),
        ...(driverProfile.model && driverProfile.model !== "default" ? { model: driverProfile.model } : {}),
        ...(driverProfile.effort ? { effort: driverProfile.effort } : {}),
        ...(driverProfile.fast !== undefined ? { fast: Boolean(driverProfile.fast) } : {}),
        ...(driverProfile.perm ? { perm: driverProfile.perm } : {}),
      },
    };
    let bound: Json | null = null;
    const spawned = await spawnHerdrTask(effective, rule, {
      ...this.#options.agent,
      onSpawn: async (task) => {
        // What this Task is about, in the Message object's own words: a later round about the
        // same object has to find it instead of spawning beside it.
        // The spawn's own declaration first: a human Message names no object, so a Task spawned
        // from chat reaches this anchor only by declaring what it is about.
        const declared = decision.actions.find((action: Json) => action.kind === "spawn_task")?.spawn?.object;
        const object = declared ?? dispatch.message?.object;
        if (object && typeof object.kind === "string" && object.kind !== "none" && typeof object.id === "string") {
          recordObject(this.stateDir, task.ref, { kind: object.kind, id: object.id });
        }
        bound = this.ledger.append("decision", {
          ...decision,
          id: ledgerId("dc"),
          why: decision.why,
          decided_by: "system",
          decided_at: this.#at(),
          occurrence: { ...decision.occurrence, round: decision.occurrence.round + 1 },
          actions: [{ kind: "noop", risk_tags: [] }],
          risk: { tags: [], requires_approval: false },
          run: { kind: decision.run?.kind ?? "build", task_ref: task.ref },
          supersedes_ref: decision.id,
          proposal: null,
        });
        this.#bindLane(bound);
        this.#tasks.set(task.ref, { ref: task.ref, space: task.space, folder: task.folder, state: "todo" });
        this.#projectQueue();
        this.#notifyNewTask(bound);
        await this.#options.agent?.onSpawn?.(task);
      },
    });
    if (!bound) throw new Error("spawn completed without a Task binding");
    this.#tasks.set(spawned.ref, { ref: spawned.ref, space: spawned.space, folder: spawned.folder, state: "running" });
    const receipt = await waitForHerdrReceipt(spawned, bound, this.#options.agent);
    const completed = await this.acceptReceipt(bound.id, receipt, spawned.folder);
    return completed.decision ?? bound;
  }

  /**
   * Where a message-driven Task runs. One resolver owns the answer: the directory the Decision
   * names has to exist, be a git repository, and — when the message names a repository — be that
   * repository, checked against its own `origin`. Anything else is asked about, never guessed and
   * never silently replaced by the Space folder.
   */
  async #locateRepoDir(decision: Json, dispatch: Dispatch): Promise<{ ok: true; folder: string } | { ok: false; prompt: string }> {
    const workspace = this.spaces.get(decision.space);
    if (!workspace?.folder) return { ok: false, prompt: `space ${decision.space} 没有配置 driver workspace` };
    const message = dispatch.message ?? {};
    const named = typeof message.repo?.path === "string" && message.repo.path ? message.repo.path
      : typeof message.repo?.name === "string" && message.repo.name ? message.repo.name : null;
    if (typeof decision.repodir !== "string") {
      if (!named) return { ok: true, folder: workspace.folder };
      return {
        ok: false,
        prompt: `这条消息指向仓库 ${named}，但没有给出它的本地目录；给出 repodir，或在 source 上声明 repo_dirs`,
      };
    }
    const target = resolve(decision.repodir.replace(/^~\//, `${homedir()}/`));
    if (!existsSync(target) || !statSync(target).isDirectory()) return { ok: false, prompt: `没有仓库目录 ${target}` };
    if (!existsSync(join(target, ".git"))) return { ok: false, prompt: `${target} 不是 git 仓库` };
    // The directory has to be the repository the message is about, not merely some repository.
    if (named) {
      const origin = await this.#gitOrigin(target);
      if (origin === null) return { ok: false, prompt: `${target} 没有 origin remote，无法确认它就是 ${named}` };
      const expected = typeof message.repo?.url === "string" && message.repo.url ? message.repo.url : named;
      if (!sameRepository(origin, expected)) {
        return { ok: false, prompt: `${target} 的 origin 是 ${origin}，不是这条消息指向的 ${expected}` };
      }
    }
    return { ok: true, folder: target };
  }

  /** What the Decision that spawned this Task said its proof has to contain. The Decision that
   * names the Task is the bound one, which carries no spawn of its own: the spawn it superseded
   * does. */
  #proofRequiredFor(taskRef: string): string[] {
    const spawn = this.ledger.decisions
      .filter((decision) => decision.run?.task_ref === taskRef)
      .map((decision) => this.ledger.decisions.find((item) => item.id === decision.supersedes_ref))
      .flatMap((decision) => decision?.actions ?? [])
      .find((action: Json) => action.kind === "spawn_task")?.spawn;
    return (Array.isArray(spawn?.proof_required) ? spawn.proof_required : []).map(String);
  }

  /** The origin remote of a directory, or null when it has none. */
  async #gitOrigin(folder: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("git", ["-C", folder, "remote", "get-url", "origin"], { timeout: 10_000 });
      const value = String(stdout).trim();
      return value || null;
    } catch {
      return null;
    }
  }

  async #executeResult(result: CoordinatorResult, dispatch: Dispatch, authorized = false, recovery = false): Promise<CoordinatorResult> {
    this.#notifyResult(result);
    if (result.dismissed) {
      // "This does not belong on the work surface": the lane closes, nothing is spawned, and the
      // person is told once — counted up, never asked to decide. Every caller of `coordinate`
      // settles a dismissal here, so no path can drop it.
      try { this.ingress.completeLane(dispatch.laneKey, this.#at(), LANE_COOLDOWN_MS); } catch {}
      const message = dispatch.message ?? {};
      this.#notifyFyi(String(message.source ?? "event"), String(message.merge?.object_key ?? dispatch.laneKey),
        "不处理这条消息", `${message.source ?? "event"} · ${result.dismissed.reason}`, dispatch.space ?? null, this.#at());
      this.#projectIngress();
      this.#projectQueue();
      return result;
    }
    if (!result.decision) return result;
    let decision = result.decision;
    this.#bindLane(decision, dispatch.laneKey);
    if (!authorized && (result.request?.kind === "approval" || result.decision.risk?.requires_approval)) return result;
    if (decision.actions.some((action: Json) => action.kind === "spawn_task")) {
      const located = await this.#locateRepoDir(decision, dispatch);
      if (!located.ok) {
        const request = this.ledger.append("request", systemQuestion(dispatch, this.#at(), located.prompt, decision.case_ref ?? null));
        const asked = { decision: null, request, message: null };
        // The question is pending, not the lane: close it so a later update of this object can be
        // judged instead of merging into a lane nobody is working on.
        this.ingress.completeLane(dispatch.laneKey, this.#at(), LANE_COOLDOWN_MS);
        this.#notifyResult(asked);
        this.#projectIngress();
        this.#projectQueue();
        return asked;
      }
      decision = await this.#executeSpawn(decision, dispatch, located.folder);
    } else if (decision.run?.task_ref && decision.actions.length === 0) {
      const persistedReceipt = this.ledger.receipts.findLast((item) => item.decision_ref === decision.id);
      if (persistedReceipt || recovery) {
        decision = await this.#recoverTaskDecision(decision);
        return { ...result, decision };
      }
      const folder = await this.#taskFolder(decision);
      await this.#taskCommand(decision, "start");
      const receipt = await waitForHerdrReceipt({
        ref: decision.run.task_ref, folder, space: decision.space,
        previousState: "ready",
      }, decision, this.#options.agent);
      const completed = await this.acceptReceipt(decision.id, receipt, folder);
      decision = completed.decision ?? decision;
    }
    return { ...result, decision };
  }

  /**
   * Narrow ticket entry: a human (or its coordinator) names space/title/brief and the
   * kernel builds the Decision itself. No second LLM round, so a human message cannot
   * double-judge; the Decision still goes through `coordinate` for schema + guard checks.
   */
  async createTicket(input: { space?: string; repodir?: string; title?: string; brief?: string; kind?: string; playbook?: string; key?: string }): Promise<Json> {
    const space = input.space;
    if (typeof space !== "string" || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space)) throw new Error("invalid space");
    const title = input.title;
    if (typeof title !== "string" || !/^(?![\s-])[^{}\r\n]{1,200}$/.test(title)) throw new Error("invalid title");
    const brief = input.brief;
    if (typeof brief !== "string" || !brief.trim() || brief.length > 200_000) throw new Error("brief must be 1–200000 chars");
    const kind = input.kind ?? "build";
    if (!["build", "review", "verify"].includes(kind)) throw new Error("kind must be build, review or verify");
    const folder = this.#repoDir(space, input.repodir);
    const playbook = this.collaboration.playbook(input.playbook ?? this.collaboration.defaultPlaybook(kind));
    // A ticket is raised once per key: a caller that retries after a timeout gets the ticket it
    // already raised, never a second one.
    const key = input.key;
    if (key !== undefined && (typeof key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(key))) throw new Error("invalid key");
    if (key) {
      const done = this.#readOutcome("ticket", key);
      if (done) return { ...done, deduped: true };
      const raised = this.ledger.messages.find((item) => item.type === "human.ticket_requested" && item.key === `human:ticket:${key}`);
      if (raised) {
        const caseOf = this.ledger.cases.findLast((item) => item.message?.ref === raised.id);
        const decision = caseOf ? this.ledger.decisions.findLast((item) => item.case_ref === caseOf.id) : null;
        return { decision_id: decision?.id ?? null, ticket_ref: decision?.run?.task_ref ?? null, deduped: true };
      }
    }

    const at = (this.#options.now ?? (() => new Date()))().toISOString();
    const id = ledgerId("msg");
    const directory = join(this.stateDir, "tickets");
    mkdirSync(directory, { recursive: true });
    const dataRef = join(directory, `${id}.md`);
    writeFileSync(dataRef, brief, { mode: 0o600 });
    const message = humanMessage({
      id, space, key: key ? `human:ticket:${key}` : `human:ticket:${id}`, type: "human.ticket_requested", title,
      dataRef: dataRef, dataDigest: `sha256:${createHash("sha256").update(brief).digest("hex")}`, at,
      ...(input.repodir ? { repodir: folder } : {}),
    });
    this.ledger.append("message", message);
    const dispatch: Dispatch = { kind: "coordinator", laneKey: message.merge.lane_key, space, message };
    const briefRef = join(this.stateDir, "briefs", `${message.id}.md`);
    const result = await this.#coordinate(dispatch, {
      ledger: this.ledger, ruleset: this.#options.ruleset, catalog: this.collaboration.catalog(),
      origin: "human", decided_by: "human", policy: this.#policy(space),
      spaceNote: `新建 ticket：${title}`,
      decide: () => ({
        decision: {
          why: `新建 ticket：${title}`.slice(0, 140),
          actions: [{
            kind: "spawn_task", risk_tags: [],
            spawn: {
              title, brief_ref: briefRef, base: "current",
              access: kind === "build" ? "edit" : "read",
              // A human ticket names its own repository when it names one; otherwise the Space
              // folder is the repository, and the brief says so instead of leaving it open.
              repodir: input.repodir ? folder : null,
              acceptance: ["brief 里写的目标全部达成"],
              // A build has to have committed; a review or a verification changes nothing, so it
              // carries no commit and no changed file, and the person checks the proof they open.
              proof_required: kind === "build" ? ["commit:*"] : [],
            },
          }],
          run: { kind },
          playbook: { name: playbook.name, version: playbook.version },
            },
        request: null,
        message: null,
      }),
      ...(this.#options.now ? { now: this.#options.now } : {}),
      ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
    });
    const executed = await this.#executeResult(result, dispatch);
    this.#projectQueue();
    const outcome = { decision_id: executed.decision?.id ?? null, ticket_ref: executed.decision?.run?.task_ref ?? null };
    if (key) this.#writeOutcome("ticket", key, outcome);
    return outcome;
  }

  /** Persist and execute one Chat CoordinatorResult; independent Questions need no Decision. */
  async commitCoordinatorResult(input: { space?: string; repodir?: string; result?: CoordinatorResult; turn_id?: string }): Promise<CoordinatorResult> {
    const space = input.space;
    if (typeof space !== "string" || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space)) throw new Error("invalid space");
    const output = input.result;
    if (!output || typeof output !== "object" || Array.isArray(output)) throw new Error("result must be a CoordinatorResult");
    const turnId = input.turn_id ?? ledgerId("turn");
    const turnKey = `human:turn:${turnId}`;
    const previousMessage = this.ledger.messages.find((message) => message.key === turnKey);
    const proposal = output.decision;
    const continued = typeof proposal?.supersedes_ref === "string"
      ? this.ledger.decisions.find((item) => item.id === proposal.supersedes_ref)
      : null;
    const repodir = input.repodir ?? proposal?.repodir ?? continued?.repodir;
    if (repodir !== undefined) assertRepodir(repodir);
    const playbookName = proposal?.playbook?.name ?? continued?.playbook?.name;
    const playbook = proposal ? (playbookName
      ? this.collaboration.playbook(playbookName)
      : proposal.run?.kind === "review" ? this.collaboration.playbook("review") : this.collaboration.playbook("feature")) : null;

    let message = previousMessage;
    if (message) {
      if (message.space_candidates?.[0] !== space) throw new Error("turn_id reused with a different space");
      const stored = JSON.parse(readFileSync(message.data_ref, "utf8"));
      if (!isDeepStrictEqual(stored.result, output) || (message.repodir ?? null) !== (repodir ?? null)) {
        throw new Error("turn_id reused with a different CoordinatorResult");
      }
      const completed = this.#readOutcome("commit", turnId);
      if (completed) return completed as CoordinatorResult;
    } else {
      const at = this.#at();
      const id = ledgerId("msg");
      const directory = join(this.stateDir, "turns");
      mkdirSync(directory, { recursive: true });
      const dataRef = join(directory, `${id}.json`);
      const body = JSON.stringify({ origin: "human", result: output });
      message = humanMessage({
        id, space, key: turnKey, type: "human.turn",
        title: String(proposal?.why ?? output.request?.prompt ?? output.message ?? "human turn").slice(0, 80),
        dataRef, dataDigest: `sha256:${createHash("sha256").update(body).digest("hex")}`, at,
        });
      writeFileSync(dataRef, body, { mode: 0o600 });
      this.ledger.append("message", message);
    }
    const dispatch: Dispatch = { kind: "coordinator", laneKey: message.merge.lane_key, space, message };
    const previousCase = this.ledger.cases.findLast((item) => item.message?.ref === message.id);
    const persistedDecision = this.ledger.decisions.find((item) => item.case_ref === previousCase?.id) ?? null;
    const persistedRequest = this.ledger.requests.find((item) => item.case_ref === previousCase?.id) ?? null;
    let result: CoordinatorResult;
    if (previousCase && (persistedDecision || persistedRequest || (!proposal && !output.request && output.message !== null))) {
      result = { decision: persistedDecision, request: persistedRequest, message: output.message ?? null };
    } else {
      result = await this.#coordinate(dispatch, {
        ledger: this.ledger, ruleset: this.#options.ruleset, catalog: this.collaboration.catalog(),
        origin: "human", decided_by: "coordinator",
        ...(playbook ? { playbook: { name: playbook.name, version: playbook.version } } : {}),
        policy: this.#policy(space),
        spaceNote: `Coordinator chat：${message.title}`,
        decide: () => ({
          ...output,
          ...(proposal ? { decision: {
            ...proposal,
            playbook: { name: playbook!.name, version: playbook!.version },
                } } : {}),
        }),
        ...(this.#options.now ? { now: this.#options.now } : {}),
        ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
      });
    }
    const executed = await this.#executeResult(result, dispatch, false, Boolean(previousMessage));
    this.#writeOutcome("commit", turnId, executed);
    this.#projectQueue();
    return executed;
  }

  /**
   * Repair entry: a `collie-task` exists but has no Decision (the coordinator used the task
   * CLI directly). Create a Decision that links it, with no spawn action, so Inbox/Ticket can
   * project the existing Work without duplicating it.
   */
  async adoptTicket(input: { space?: string; task_ref?: string; title?: string; brief?: string; kind?: string; folder?: string; object?: TaskObject }): Promise<Json> {
    const space = input.space;
    if (typeof space !== "string" || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space)) throw new Error("invalid space");
    const taskRef = input.task_ref;
    if (typeof taskRef !== "string" || !taskRef.trim() || taskRef.length > 240) throw new Error("invalid task_ref");
    const task = input.folder ? await this.#showTask(taskRef, input.folder) : null;
    const title = input.title ?? task?.title;
    if (typeof title !== "string" || !/^(?![\s-])[^{}\r\n]{1,200}$/.test(title)) throw new Error("invalid title");
    const kind = input.kind ?? "build";
    if (!["build", "review", "verify"].includes(kind)) throw new Error("kind must be build, review or verify");
    // What the adopted Task is about, when the caller knows it: the same anchor a spawn writes,
    // so the "one active Task per object" gate sees this Task from now on.
    if (input.object && input.object.kind !== "none" && input.object.id) {
      recordObject(this.stateDir, taskRef, input.object);
    }
    const existing = this.ledger.decisions.findLast((decision) => decision.run?.task_ref === taskRef);
    if (existing) return { decision_id: existing.id, ticket_ref: taskRef, adopted: false };

    const brief = typeof input.brief === "string" && input.brief.trim()
      ? input.brief.slice(0, 200_000)
      : task?.prompt ?? `# ${title}\n\nAdopted existing task ${taskRef}.`;
    const at = (this.#options.now ?? (() => new Date()))().toISOString();
    const id = ledgerId("msg");
    const directory = join(this.stateDir, "tickets");
    mkdirSync(directory, { recursive: true });
    const dataRef = join(directory, `${id}.md`);
    writeFileSync(dataRef, brief, { mode: 0o600 });
    const message = humanMessage({
      id, space, key: `human:ticket:adopt:${id}`, type: "human.ticket_requested", title,
      dataRef: dataRef, dataDigest: `sha256:${createHash("sha256").update(brief).digest("hex")}`, at,
    });
    this.ledger.append("message", message);
    const dispatch: Dispatch = { kind: "coordinator", laneKey: message.merge.lane_key, space, message };
    const decision = await this.#coordinate(dispatch, {
      ledger: this.ledger, ruleset: this.#options.ruleset, catalog: this.collaboration.catalog(),
      origin: "human", decided_by: "human", policy: this.#policy(space),
      spaceNote: `接入已有 task：${title}`,
      decide: () => ({
        decision: {
          why: `接入已有 task：${title}`.slice(0, 140),
          actions: [],
          run: { task_ref: taskRef, kind },
          // The Task's own Project, so a human start resolves the Project layer it belongs to.
            },
        request: null,
        message: null,
      }),
      ...(this.#options.now ? { now: this.#options.now } : {}),
      ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
    });
    this.#projectQueue();
    return { decision_id: decision.decision!.id, ticket_ref: taskRef, adopted: true };
  }

  /** Each ingress job gets a fresh headless Coordinator, serialized per space, run in the Space's own folder. */
  async #decideWithCoordinator(job: Json, space: string): Promise<CoordinatorResult> {
    const config = coordinatorConfig(this.#coordinatorSettings(), space);
    const folder = this.spaces.get(space)?.folder;
    const { result } = await enqueueCoordinatorJob(space, () => runCoordinator(job, config, {
      ...(this.#options.coordinator?.run ? { run: this.#options.coordinator.run } : {}),
      // One judgment is a one-shot run over the whole snapshot: a slow model at a high effort can
      // take minutes on a full queue. Cutting it short leaves the Case without a Decision, and the
      // lane open, so the budget is generous on purpose.
      timeoutMs: this.#options.coordinator?.timeoutMs ?? 1_200_000,
      ...(this.#options.now ? { now: this.#options.now } : {}),
      ...(folder ? { cwd: folder } : {}),
    }));
    return {
      decision: result.decision ?? null,
      request: result.request ?? null,
      message: result.message ?? null,
      dismissed: result.dismissed ?? null,
    };
  }

  async #dispatch(dispatch: Dispatch, verdict?: Verdict): Promise<CoordinatorResult> {
    if (dispatch.kind === "record_only") return this.#recordOnly(dispatch);
    if (dispatch.kind === "coordinator") {
      const candidates = dispatch.message?.space_candidates ?? [];
      // The pipeline decides whether a Space has to be chosen; a retry without a verdict asks the
      // same question from the Message itself.
      const choose = verdict ? verdict.stage === "attribute" : needsSpaceChoice(dispatch.message ?? {});
      const decide = choose
        ? () => ({
          decision: null,
          request: {
            kind: "question",
            prompt: `这条消息属于多个 space（${candidates.join(" / ")}），请选择 primary`,
            context_ref: null, task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null,
          },
          message: null,
        })
        : this.#options.decide ?? (async (job: Json): Promise<CoordinatorResult> => {
          if (this.#options.coordinator) return this.#decideWithCoordinator(job, job.space.primary);
          return {
            decision: null,
            request: {
              kind: "question", prompt: "这条事件需要怎么处理？",
              context_ref: null, task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null,
            },
            message: null,
          };
        });
      const result = await this.#coordinate(dispatch, {
        ledger: this.ledger, ruleset: this.#options.ruleset, catalog: this.collaboration.catalog(), decide,
        policy: this.#policy(dispatch.space ?? ""),
        ...(this.#options.now ? { now: this.#options.now } : {}),
        ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
      });
      if (result.decision) this.#bindLane(result.decision, dispatch.laneKey);
      const executed = await this.#executeResult(result, dispatch);
      if (executed.decision?.actions?.every((action: Json) => action.kind === "noop") && !executed.decision.run?.task_ref) {
        this.ingress.completeLane(dispatch.laneKey, this.#at(), LANE_COOLDOWN_MS);
      }
      this.#projectIngress();
      this.#projectQueue();
      return executed;
    }
    throw new Error(`unsupported dispatch kind: ${(dispatch as Json).kind}`);
  }

  #recordOnly(dispatch: Dispatch): CoordinatorResult {
    const request = this.ledger.append("request", recordOnlyRequest(dispatch, this.#at()));
    const result = { decision: null, request, message: null };
    this.#notifyResult(result);
    this.#projectQueue();
    return result;
  }

  async #taskDecision(task: Json, object?: TaskObject): Promise<Json> {
    const ref = String(task.ref);
    this.#tasks.set(ref, structuredClone(task));
    const existing = this.ledger.decisions.findLast((decision) => decision.run?.task_ref === ref);
    if (existing) return existing;
    const adopted = await this.adoptTicket({
      space: task.space, task_ref: ref, title: task.title ?? ref,
      brief: task.prompt ?? `Continue ${ref}`, kind: "build",
      ...(object ? { object } : {}),
    });
    return this.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
  }

  /** Active Tasks (running / ready) that are about this object, by ref: the adapter's own list,
   * judged by the same rule the spawn gate uses. */
  async #boundTasks(object: TaskObject): Promise<string[]> {
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    const groups = await run(["list", "--all", "--slim", "--json"]);
    const tasks = (Array.isArray(groups) ? groups : [groups])
      .flatMap((group: Json) => group?.tasks ?? [])
      .map((task: Json) => ({ ref: typeof task?.ref === "string" ? task.ref : "", state: String(task?.state ?? "") }));
    return boundTasks(tasks, object, loadObjects(this.stateDir));
  }

  async #showTask(ref: string, folder?: string): Promise<Json> {
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    return run(["show", ref, ...(folder ? ["--folder", folder] : []), "--json"]);
  }

  async taskCommand(args: string[]): Promise<Json> {
    const [command, ...rest] = args;
    if (!publicTaskCommands.includes(command)) {
      throw new Error("collie task supports only " + publicTaskCommands.join("/"));
    }
    // Every adapter call is parsed as JSON, and the adapter prints text without --json:
    // ask for JSON once, whatever the command, instead of keeping a list of the ones that need it.
    const forwarded = args.includes("--json") ? args : [...args, "--json"];
    const machine = argValue(args, "--on");
    if (machine) {
      const remoteArgs = forwarded.filter((_, index) => index !== args.indexOf("--on") && index !== args.indexOf("--on") + 1);
      const run = this.#options.runtime?.run ?? defaultRuntimeRunner;
      return JSON.parse(await run("hc", ["exec", "--on", machine, "--", "collie", "task", ...remoteArgs]) || "{}");
    }
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    if (["list", "show", "status", "edit"].includes(command)) {
      // These answer from the stores too (a queued Task's reason is its store's max_running),
      // so they get every store's resolved values, picked by the Task's own ids.
      const line = args.includes("--task-store") ? forwarded : [...forwarded, "--task-store",
        JSON.stringify(taskStoreForProcess(this.#taskSettings(), this.#taskStoreTargets()))];
      if (command !== "list") return run(line);
      // `list` is how the Coordinator asks what already exists, so the service filters and
      // annotates here; the adapter never sees a flag it does not know.
      const states = argValue(args, "--state")?.split(",").map((state) => state.trim()).filter(Boolean) ?? null;
      const object = parseObjectFlag(argValue(args, "--object"));
      const groups = await run(withoutFlags(line, ["--state", "--object"]));
      const objects = loadObjects(this.stateDir);
      return (Array.isArray(groups) ? groups : [groups]).map((group: Json) => ({
        ...group,
        tasks: (group?.tasks ?? [])
          .map((task: Json) => ({ ...task, object: objects[String(task.ref)] ?? null }))
          .filter((task: Json) => (!states || states.includes(String(task.state)))
            && (!object || sameObject(task.object, object))),
      }));
    }

    if (command === "add") {
      // A human's add gets the same resolved values a spawn gets. The long form names each
      // Space/Project, so a Task the adapter places in a Space it chose itself still takes that
      // Space's layer. The adapter resolves none of these keys itself.
      // A Task is about an object, and the object is declared here: without the declaration a
      // second Task for the same object could never be refused. `none` is the explicit no-object.
      const declared = argValue(args, "--object");
      if (declared === undefined) {
        throw new Error("collie task add 需要 --object <kind>:<id>；确实不属于任何对象就写 --object none");
      }
      const object = declared === "none" ? { kind: "none", id: "none" } : parseObjectFlag(declared);
      if (!object) throw new Error("collie task add 需要 --object <kind>:<id>");
      if (object.kind !== "none") {
        const hits = await this.#boundTasks(object);
        if (hits.length) {
          throw new Error(`这个对象已有活跃 Task：${hits.join("、")}；`
            + (hits.length > 1
              ? "先发 Question Request 让人选要续接哪一个，不要新建第二个 Task。"
              : "续接请用 collie task start <task>，不要新建第二个 Task。"));
        }
      }
      const line = args.includes("--task-store") ? forwarded : [...forwarded, "--task-store",
        JSON.stringify(taskStoreForProcess(this.#taskSettings(), this.#taskStoreTargets()))];
      const task = await run(withoutFlags(line, ["--object"]));
      const ref = typeof task?.ref === "string" ? task.ref : null;
      if (object.kind !== "none" && ref) recordObject(this.stateDir, ref, object);
      const decision = await this.#taskDecision(task, object);
      this.#notifyNewTask(decision);
      return { ...task, decision_id: decision.id };
    }

    const ref = rest[0];
    if (typeof ref !== "string" || !ref) throw new Error(`${command} requires a canonical Task ref`);
    const folder = argValue(rest, "--folder");
    const task = await this.#showTask(ref, folder);
    task.space ??= argValue(rest, "--space");
    const decision = await this.#taskDecision(task);

    if (command === "start") {
      const result = await this.#taskCommand(decision, "start", undefined, folder);
      this.#tasks.set(ref, { ...task, ...result, state: "running" });
      return { ...result, decision_id: decision.id };
    }

    if (command === "ready") {
      if (task.state === "ready") {
        const changedAt = isoMs(task.ready_at);
        const existing = this.ledger.receipts.find((receipt) => receipt.task.id === ref && receipt.task.state_changed_at === changedAt);
        if (existing) return { receipt: existing, decision };
      } else if (task.state !== "running") {
        throw new Error(`${ref} is ${task.state}; only a running task can become ready`);
      } else {
        await run(forwarded);
      }
      const receipt = await waitForHerdrReceipt({
        ref, folder: folder ?? task.folder, space: decision.space, previousState: task.state,
      }, decision, this.#options.agent);
      const completed = await this.acceptReceipt(decision.id, receipt, folder);
      return { receipt, decision: completed.decision ?? decision, result: completed };
    }

    const receipt = this.ledger.receipts.findLast((item) => item.task?.id === ref);
    const outcome = await this.reply({
      space: decision.space, task_ref: ref,
      ...(command === "accept" ? { receipt_ref: receipt?.id } : {}),
      option: command === "accept" ? "accept" : "archive", message: "",
      turn_id: `task:${command}:${ref}:${receipt?.id ?? task.state}`,
    });
    return { ...outcome, decision_id: decision.id };
  }

  async artifactCommand(args: string[], cwd = process.cwd(), env: Record<string, string> = {}): Promise<Json> {
    const machine = argValue(args, "--on");
    const run = this.#options.runtime?.run ?? defaultRuntimeRunner;
    if (machine) {
      const remoteArgs = args.filter((_, index) => index !== args.indexOf("--on") && index !== args.indexOf("--on") + 1);
      const environment = Object.entries(env).map(([key, value]) => `${key}=${value}`);
      const text = await run("hc", ["exec", "--on", machine, "--", ...(environment.length ? ["env", ...environment] : []), "collie", "artifact", ...remoteArgs]);
      return { text };
    }
    const script = [
      resolve(new URL("../mods/collie-artifacts/runtime/artifact_adapter.py", import.meta.url).pathname),
      join(homedir(), ".config", "herdr-app", "mods", "collie-artifacts", "runtime", "artifact_adapter.py"),
    ].find((path) => existsSync(path));
    if (!script) throw new Error("Artifact runtime adapter is not installed");
    return { text: await run("python3", [script, ...args], { cwd, env }) };
  }

  async switchTask(input: { task?: string; argv?: string[] }): Promise<Json> {
    if (typeof input.task !== "string" || !input.task) throw new Error("switch requires a canonical Task ref");
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    // switch re-arms the agent from the Task's store (notes, branch pattern): hand it every
    // store's resolved values, picked by the Task's own ids.
    const args = ["switch", input.task, ...(Array.isArray(input.argv) ? input.argv : [])];
    const line = args.includes("--task-store") ? args : [...args, "--task-store",
      JSON.stringify(taskStoreForProcess(this.#taskSettings(), this.#taskStoreTargets()))];
    return run(line.includes("--json") ? line : [...line, "--json"]);
  }

  /** Every Space this machine may touch: the ones the settings file knows and the ones the
   * workspaces file configures. A process that spans several stores gets one entry each. */
  #taskStoreTargets(): string[] {
    const settings = this.#taskSettings();
    return [...new Set([...knownSpaces(settings), ...Object.keys(this.#options.workspaces ?? {})])].sort();
  }

  // Live terminals with their labels: `hc ls` carries none, so each one is read.
  async #liveTerminals(): Promise<Json[]> {
    const listed = await this.#runtimeJson("hc", ["ls", "--json"]);
    const out: Json[] = [];
    for (const terminal of listed?.terminals ?? []) {
      const address = terminal?.address;
      if (terminal?.state !== "live" || typeof address !== "string" || !address) continue;
      // A terminal that ends between the list and the read is not ours to judge.
      const full = await this.#runtimeJson("hc", ["get", address, "--json"]).catch(() => null);
      if (full) out.push({ ...terminal, ...full });
    }
    return out;
  }

  // A live terminal whose Task no longer exists is a leak: a store deleted outside the service,
  // or a release that failed after the Receipt (LIFE §7 lets it only log). What owns a terminal is
  // the service's judgment; Herdr only kills what it is told to.
  async reapOrphanTerminals(live?: Json[]): Promise<string[]> {
    const terminals = live ?? await this.#liveTerminals();
    // Nothing to judge: don't pay for the adapter's lists when no Task terminal is live.
    if (!terminals.some((terminal) => typeof terminal.labels?.["herdr.task"] === "string")) return [];
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    const runtime = this.#options.runtime?.run ?? defaultRuntimeRunner;
    const known = new Set<string>();
    // One list is the whole truth: the adapter returns every Task in every state, done included,
    // so a terminal whose Task is done is never mistaken for an orphan.
    const groups = await run(["list", "--all", "--slim", "--json"]);
    for (const group of Array.isArray(groups) ? groups : [groups]) {
      for (const task of group?.tasks ?? []) if (typeof task?.key === "string") known.add(task.key);
    }
    const reaped: string[] = [];
    for (const terminal of terminals) {
      const address = String(terminal.address ?? "");
      // Another machine's service owns its terminals.
      if (!address || address.includes("/")) continue;
      const key = terminal.labels?.["herdr.task"];
      if (typeof key !== "string" || known.has(key)) continue;
      await runtime("hc", ["kill", address]);
      reaped.push(address);
    }
    return reaped;
  }

  /** One re-judgment per object whose updates coalesced while its lane was cooling down. */
  async #flushDueLanes(): Promise<number> {
    const due = this.ingress.dueLanes(this.#at());
    for (const lane of due) {
      // The source's own rules apply to the owed re-judgment exactly as they do to a fresh
      // Message: an object a rule refuses never becomes a Case, however it got here.
      const refusal = relevanceRefusal(lane.event, this.#rulesFor(String(lane.event.source ?? "")));
      if (refusal) {
        this.#dismiss(lane.event, refusal, lane.laneKey, lane.space, this.#at(), true);
        continue;
      }
      const dispatch: Dispatch = { kind: "coordinator", laneKey: lane.laneKey, space: lane.space, message: lane.event };
      try {
        await this.#dispatch(dispatch);
      } catch (error) {
        // The lane stays re-armed: closing it with a cooldown lets the next tick try again instead
        // of leaving the object silent forever.
        console.error(`collie lane ${lane.laneKey} re-judgment failed: ${error instanceof Error ? error.message : error}`);
        this.ingress.completeLane(lane.laneKey, this.#at(), LANE_COOLDOWN_MS, true);
      }
    }
    if (due.length) { this.#projectIngress(); this.#projectQueue(); }
    return due.length;
  }

  async tickTasks(): Promise<Json> {
    // The checks and the poll are network work: they must not hold up an API request, so they
    // run in the background and the tick returns at once.
    if (!this.#checking) {
      this.#checking = true;
      void this.refreshChecks().catch(() => {}).finally(() => { this.#checking = false; });
    }
    // Herdr's Spaces change while Collie runs: refresh from the core API at most once a minute.
    if (Date.now() - this.spacesAt > 60_000) { this.spacesAt = Date.now(); await this.refreshSpaces(); }
    // External events are read, never pushed: a source that is due is polled here.
    if (!this.#polling) {
      this.#polling = true;
      void this.pollSources().catch((error) => console.error(`collie source poll failed: ${error instanceof Error ? error.message : error}`))
        .finally(() => { this.#polling = false; });
    }
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    // A tick touches every store on this machine: it gets each space's
    // already-resolved task-store settings, picked by exact id, instead of reading a file.
    const settings = this.#taskSettings();
    const targets = this.#taskStoreTargets();
    const store = taskStoreForProcess(settings, targets);
    const result = await run(["tick", "--json", "--task-store", JSON.stringify(store)]);
    const live = await this.#liveTerminals().catch(() => []);
    // A machine to tick is one whose Coordinator or resumable agent is live here.
    const machines = new Set<string>();
    for (const terminal of live) {
      const labels = terminal.labels ?? {};
      const address = String(terminal.address ?? "");
      if (address.includes("/") && (labels["herdr.role"] === "coordinator" || labels["herdr.resume"])) {
        machines.add(address.split("/")[0]);
      }
    }
    for (const machine of machines) {
      // The other machine answers to its own layer (machines[machine]) in this file, not to
      // machines[here]: it is handed values resolved for it, and reads no file itself.
      const remoteStore = taskStoreForProcess(settings, targets, machine);
      await run(["--on", machine, "tick", "--json", "--task-store", JSON.stringify(remoteStore)]);
    }
    // Reaping must never keep receipts from being reconciled.
    const reaped = await this.reapOrphanTerminals(live).catch((error) => {
      console.error(`collie orphan reap failed: ${error instanceof Error ? error.message : error}`);
      return [] as string[];
    });
    await this.reconcileReadyReceipts();
    const rejudged = await this.#flushDueLanes();
    await this.refreshSettingsSnapshot();
    return { ...result, reaped, rejudged };
  }

  async reconcileReadyReceipts(): Promise<Json[]> {
    const recovered: Json[] = [];
    for (const space of Object.keys(this.#options.workspaces ?? {})) {
      const { active } = await herdrTaskSnapshot(space, {
        ...(this.#options.agent?.run ? { run: this.#options.agent.run } : {}),
        ...(this.#options.now ? { now: this.#options.now } : {}),
      });
      for (const task of active.filter((item) => item.state === "ready")) {
        const changedAt = isoMs(task.ready_at);
        const existing = this.ledger.receipts.find((receipt) => receipt.task.id === task.ref && receipt.task.state_changed_at === changedAt);
        if (existing) continue;
        const decision = await this.#taskDecision(task);
        const receipt = await waitForHerdrReceipt({
          ref: task.ref, folder: task.folder, space: decision.space, previousState: "running",
        }, decision, this.#options.agent);
        recovered.push(await this.acceptReceipt(decision.id, receipt, task.folder));
      }
    }
    return recovered;
  }

  async #taskFolder(decision: Json): Promise<string> {
    const taskRef = decision.run?.task_ref;
    const hasRef = typeof taskRef === "string" && taskRef !== "";
    // A Task's identity is its store: one created in a Project folder keeps that store even when
    // the Decision that starts or finalizes it names no folder. What the adapter already
    // reported for it wins.
    const known = hasRef ? this.#tasks.get(taskRef as string)?.folder : undefined;
    if (typeof known === "string" && known) return known;
    let direct: string;
    try {
      direct = this.#repoDir(decision.space, decision.repodir);
    } catch (error) {
      if (!hasRef) throw error;
      const view = await (this.#options.agent?.run ?? defaultHerdrRunner)(["show", taskRef as string, "--json"]);
      if (typeof view.folder !== "string" || !view.folder) throw error;
      return view.folder;
    }
    if (!hasRef) return direct;
    // The Space's folder is only a guess: confirm which of this Space's folders owns the ref, so
    // start, release and recovery all reach the Task where it really lives.
    return await this.#folderOwning(taskRef as string, [direct, ...this.#spaceFolders(decision.space)]) ?? direct;
  }

  /** This Space's folder, plus the folders Collie already knows its own Tasks run in. */
  #spaceFolders(space: string): string[] {
    const entry = this.spaces.get(space);
    if (!entry) return [];
    // A Task may live in a folder a Decision named. What Collie already knows about its own Tasks
    // is evidence; nobody's directory layout is a guess Collie may make.
    const found: string[] = [entry.folder];
    for (const task of this.#tasks.values()) {
      if (task?.space === space && typeof task.folder === "string" && task.folder) found.push(task.folder);
    }
    return [...new Set(found)];
  }

  /** Which of these folders owns the ref, or null when none of them does. A `show` that does not
   * find the Task changes nothing: the adapter writes no store for a ref it refuses. */
  async #folderOwning(taskRef: string, candidates: string[]): Promise<string | null> {
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    for (const folder of [...new Set(candidates)]) {
      const view = await run(["show", taskRef, "--folder", folder, "--json"]).catch(() => null);
      if (view && typeof view === "object" && typeof view.folder === "string" && view.folder) return view.folder;
    }
    return null;
  }

  async #taskCommand(decision: Json, command: "accept" | "done" | "start", doneBy?: "coordinator" | "human", folderOverride?: string): Promise<Json> {
    const taskRef = decision.run?.task_ref;
    if (typeof taskRef !== "string" || !taskRef) throw new Error("task finalization requires Decision.run.task_ref");
    const folder = folderOverride ?? await this.#taskFolder(decision);
    const args = [command, taskRef, "--folder", folder,
      ...(command === "start" ? ["--space", decision.space] : []), "--json",
      // start is a second adapter process: it resolves nothing itself, so the public start
      // path hands it the same resolved values a spawn does.
      ...(command === "start" ? ["--task-store", JSON.stringify(taskStoreValues(this.#taskSettings(), {
        space: decision.space,
      }))] : [])];
    if (doneBy) args.push("--done-by", doneBy);
    const run = this.#options.agent?.run ?? defaultHerdrRunner;
    try {
      return await run(args);
    } catch (error) {
      if (command === "start") throw error;
      // Accept/archive/drop remain valid only when show explicitly proves the Task is gone.
      try {
        const task = await run(["show", taskRef, "--folder", folder, "--json"]);
        if (task?.state === "done") return task;
        if (typeof task?.error === "string" && task.error.includes(`No task ${taskRef}`)) {
          return { ref: taskRef, state: "done", missing: true };
        }
      } catch (showError) {
        const message = String(showError instanceof Error ? showError.message : showError);
        if (message.includes(`No task ${taskRef}`)) return { ref: taskRef, state: "done", missing: true };
      }
      // The folder came from the Space, but the Task lives in the store that owns its ref. When
      // this folder does not own it, finalize it in the Project folder that does.
      const owner = await this.#folderOwning(taskRef, this.#spaceFolders(decision.space).filter((candidate) => candidate !== folder));
      if (!owner) throw error;
      return run(args.map((arg, index) => (index === args.indexOf("--folder") + 1 ? owner : arg)));
    }
  }

  async reply(input: {
    space?: string; request_id?: string; task_ref?: string; receipt_ref?: string;
    option?: string; message?: string | null; turn_id: string; snooze_until?: string;
    /** Record the fact only: the Coordinator that already has the words judges and commits. */
    record_only?: boolean;
  }): Promise<Json> {
    // The contract is shared with whoever builds the payload (service/reply-input.ts): an absent
    // message is "", as `collie reply` fills an absent --message. `message` below is the human
    // Message envelope, so the Reply's own words are `words`.
    const { message: words } = replyInput(input);
    const previous = this.ledger.messages.find((message) => message.type === "human.reply" && message.reply?.turn_id === input.turn_id);
    const request = input.request_id
      ? this.ledger.requests.find((item) => item.request_id === input.request_id)
      : null;
    if (input.request_id && !request) throw new Error(`unknown request: ${input.request_id}`);
    const receipt = input.receipt_ref
      ? this.ledger.receipts.find((item) => item.id === input.receipt_ref)
      : null;
    if (input.receipt_ref && !receipt) throw new Error(`unknown receipt: ${input.receipt_ref}`);
    const taskRef = input.task_ref ?? request?.task_ref ?? receipt?.task?.id ?? null;
    if (taskRef !== null && (typeof taskRef !== "string" || !taskRef || taskRef.length > 240)) throw new Error("invalid task_ref");
    if (request?.task_ref && taskRef !== request.task_ref) throw new Error("reply task_ref does not match Request");
    if (receipt?.task?.id && taskRef !== receipt.task.id) throw new Error("reply task_ref does not match Receipt");
    if (input.receipt_ref && request?.receipt_ref && input.receipt_ref !== request.receipt_ref) throw new Error("reply receipt_ref does not match Request");
    const linked = taskRef ? this.ledger.decisions.findLast((decision) => decision.run?.task_ref === taskRef) : null;
    const space = input.space ?? request?.space ?? receipt?.task?.space ?? linked?.space;
    if (typeof space !== "string" || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space)) throw new Error("reply requires a valid space");
    if (request && request.space !== space) throw new Error("reply space does not match Request");
    const directTaskReply = input.option === "archive" || input.option === "drop"
      || (input.option === "accept" && request?.kind !== "approval");
    if (input.option === "accept" && request?.kind !== "approval" && taskRef && !receipt) {
      throw new Error("accept requires receipt_ref");
    }
    const reply = {
      request_id: input.request_id ?? null,
      task_ref: taskRef,
      receipt_ref: input.receipt_ref ?? null,
      option: input.option ?? null,
      message: words,
      turn_id: input.turn_id,
      snooze_until: input.snooze_until ?? null,
    };
    let message = previous;
    if (message) {
      if (!isDeepStrictEqual(message.reply, reply) || message.space_candidates?.[0] !== space) {
        throw new Error("turn_id reused with a different Reply");
      }
      const completed = this.#readOutcome("reply", input.turn_id);
      if (completed) return completed;
    } else {
      const at = this.#at();
      const id = ledgerId("msg");
      const directory = join(this.stateDir, "replies");
      mkdirSync(directory, { recursive: true });
      const dataRef = join(directory, `${id}.json`);
      const body = JSON.stringify(reply);
      message = humanMessage({
        id, space, key: `human:reply:${input.turn_id}`, type: "human.reply",
        title: (words || input.option || "Reply").slice(0, 80),
        dataRef, dataDigest: `sha256:${createHash("sha256").update(body).digest("hex")}`, at,
        ...(linked?.repodir ? { repodir: linked.repodir } : {}),
      });
      message.reply = reply;
      if (taskRef) {
        message.object = { kind: "task", id: taskRef };
        const laneId = linked?.id ?? createHash("sha256").update(taskRef).digest("hex").slice(0, 16);
        message.merge.lane_key = `task:${laneId}`;
        message.merge.object_key = `task:${laneId}`;
      }
      const completeMessage = projectMessage(message);
      const validation = protocol.validate(completeMessage, "urn:collie:message:v1");
      if (!validation.valid) throw new Error(`invalid human.reply: ${JSON.stringify(validation.errors)}`);
      writeFileSync(dataRef, body, { mode: 0o600 });
      message = this.ledger.append("message", message);
    }
    const saved = message;
    const savedIdentity = saved.id ?? saved.ref;
    const priorReplies = this.ledger.messages.filter((item) => item.type === "human.reply" && (item.id ?? item.ref) !== savedIdentity);
    const wasPending = request
      ? pendingRequest(request, this.ledger.requests, priorReplies, this.#at())
      : false;
    let result: CoordinatorResult | null = null;
    let delivery: Json | null = null;
    if (directTaskReply && taskRef) {
      const taskDecision = linked ?? { space, run: { kind: "build", task_ref: taskRef } };
      await this.#taskCommand(taskDecision, input.option === "accept" ? "accept" : "done", "human");
      this.#tasks.set(taskRef, { ...this.#tasks.get(taskRef), ref: taskRef, space, state: "done" });
      const laneKey = linked ? this.ingress.laneForDecision(linked.id) : null;
      if (laneKey) this.ingress.completeLane(laneKey);
      this.#projectIngress();
    } else if (request?.kind === "approval" && input.option === "accept" && wasPending) {
      const decisionId = request.action_ref.split(":")[0];
      const decision = this.ledger.decisions.find((item) => item.id === decisionId);
      if (!decision) throw new Error(`unknown decision: ${decisionId}`);
      const receivedError = approvalError(request, saved, decision, this.ledger.requests, priorReplies, saved.received_at);
      const currentError = approvalError(request, saved, decision, this.ledger.requests, priorReplies, this.#at());
      if (receivedError || currentError) throw new Error(receivedError ?? currentError);
      const actionIndex = Number(request.action_ref.split(":")[1]);
      if (decision.actions[actionIndex]?.kind === "emit_command") {
        delivery = await this.deliver(decisionId);
      } else {
        const sourceCase = this.ledger.cases.find((item) => item.id === request.case_ref);
        const sourceRef = sourceCase?.message?.ref;
        const source = this.ledger.messages.find((item) => (item.id ?? item.ref) === sourceRef)
          ?? this.ledger.events.find((item) => item.id === sourceRef);
        if (!source || !sourceCase) throw new Error("approval source Message is unavailable");
        const dispatch: Dispatch = {
          kind: "coordinator", laneKey: source.merge?.lane_key ?? sourceCase.message.lane_key,
          space, message: source,
        };
        result = await this.#executeResult({ decision, request: null, message: null }, dispatch, true, Boolean(previous));
      }
    } else if (!input.record_only && input.option !== "later" && (!request || wasPending)
      && (this.#options.decide || this.#options.coordinator)) {
      const requestCase = request ? this.ledger.cases.find((item) => item.id === request.case_ref) : null;
      const sourceLane = request ? requestCase?.message?.lane_key : saved.merge.lane_key;
      if (request && (!requestCase || typeof sourceLane !== "string")) throw new Error("request source Case is unavailable");
      const dispatch: Dispatch = { kind: "coordinator", laneKey: sourceLane, space, message: saved };
      const previousCase = this.ledger.cases.findLast((item) => item.message?.ref === savedIdentity);
      const persistedDecision = this.ledger.decisions.find((item) => item.case_ref === previousCase?.id) ?? null;
      const persistedRequest = this.ledger.requests.find((item) => item.case_ref === previousCase?.id) ?? null;
      const coordinated = previousCase && (persistedDecision || persistedRequest)
        ? { decision: persistedDecision, request: persistedRequest, message: null }
        : await this.#coordinate(dispatch, {
          ledger: this.ledger, ruleset: this.#options.ruleset, catalog: this.collaboration.catalog(),
          decide: this.#options.decide ?? ((job: Json) => this.#decideWithCoordinator(job, space)),
          origin: "human", decided_by: "coordinator", policy: this.#policy(space),
          ...(this.#options.now ? { now: this.#options.now } : {}),
          ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
        });
      result = await this.#executeResult(coordinated, dispatch, false, Boolean(previous));
    }
    if (request?.kind === "question" && wasPending) {
      const sourceLane = this.ledger.cases.find((item) => item.id === request.case_ref)?.message?.lane_key;
      const noActiveWork = !result?.request && (!result?.decision
        || (result.decision.actions.every((action: Json) => action.kind === "noop") && !result.decision.run?.task_ref));
      if (sourceLane && noActiveWork) {
        try { this.ingress.completeLane(sourceLane); }
        catch (error) {
          if (!(error instanceof Error) || !error.message.includes("unknown lane")) throw error;
        }
        this.#projectIngress();
      }
    }
    const outcome = { reply: saved, result, ...(delivery ? { delivery } : {}) };
    this.#writeOutcome("reply", input.turn_id, outcome);
    this.#projectQueue();
    return outcome;
  }

  async retryMessage(messageId: string): Promise<CoordinatorResult> {
    const failedCase = this.ledger.cases.find((item) => item.id === messageId);
    const source = this.ledger.messages.find((item) => item.id === (failedCase?.message?.ref ?? messageId))
      ?? this.ledger.events.find((item) => item.id === (failedCase?.message?.ref ?? messageId));
    if (!source) throw new Error(`unknown source Message or Case: ${messageId}`);
    const space = failedCase?.space?.primary ?? source.space_candidates?.[0];
    if (typeof space !== "string") throw new Error("source has no resolved space");
    const dispatch: Dispatch = {
      kind: "coordinator", laneKey: source.merge?.lane_key ?? `message:${source.id}`, space, message: source,
    };
    return this.#dispatch(dispatch);
  }

  async deliver(decisionId: string): Promise<Json> {
    const decision = this.ledger.decisions.find((item) => item.id === decisionId);
    if (!decision) throw new Error(`unknown decision: ${decisionId}`);
    const indexes = decision.actions.flatMap((action: Json, index: number) => action.kind === "emit_command" ? [index] : []);
    if (indexes.length !== 1) throw new Error(`expected one emit_command, got ${indexes.length}`);
    const actionIndex = indexes[0];
    const action = decision.actions[actionIndex];
    const actionRef = `${decision.id}:${actionIndex}`;
    const recorded = this.ledger.deliveries.find((item) => item.decision_ref === decision.id && item.action_ref === actionRef);
    if (recorded) return recorded;

    const replies = this.ledger.messages.filter((message) => message.type === "human.reply");
    const requests = this.ledger.requests.filter((request) => request.kind === "approval" && request.action_ref === actionRef);
    const authorized = requests.some((request) => replies.some((reply) => {
      if (reply.reply?.request_id !== request.request_id || reply.reply?.option !== "accept") return false;
      const identity = reply.id ?? reply.ref;
      const prior = replies.filter((candidate) => (candidate.id ?? candidate.ref) !== identity);
      return approvalError(request, reply, decision, this.ledger.requests, prior, reply.received_at) === null
        && approvalError(request, reply, decision, this.ledger.requests, prior, this.#at()) === null;
    }));
    if (!authorized) throw new Error("emit requires a current Approval Request and final human accept");

    const target = action.egress.target;
    const deliver = { gitlab: deliverGitlab, github: deliverGithub, im: deliverIm }[target];
    if (!deliver) throw new Error(`unsupported delivery target: ${target}`);
    const output = await deliver(decision, { ...(this.#options.delivery?.[target] ? { run: this.#options.delivery[target] } : {}) });
    const fact = {
      id: ledgerId("dl"), decision_ref: decision.id, action_ref: actionRef,
      op: action.egress.op,
      outcome: { merge: "merged", comment: "commented", close: "closed", notify: "notified" }[action.egress.op],
      delivered_at: this.#at(),
      ...(output !== undefined ? { result: output } : {}),
    };
    const saved = this.ledger.append("delivery", fact);
    const laneKey = this.ingress.laneForDecision(decision.id);
    if (laneKey && !decision.run?.task_ref) this.ingress.completeLane(laneKey);
    this.#projectIngress();
    this.#projectQueue();
    return saved;
  }

  async acceptReceipt(decisionId: string, receipt: Json, folder?: string): Promise<CoordinatorResult> {
    const decision = this.ledger.decisions.find((item) => item.id === decisionId);
    if (!decision) throw new Error(`unknown decision: ${decisionId}`);
    if (receipt.decision_ref !== decisionId) throw new Error(`receipt ${receipt.id} belongs to another Decision`);
    if (receipt.task?.id !== decision.run?.task_ref) throw new Error(`receipt ${receipt.id} belongs to another Task`);
    const sameState = this.ledger.receipts.find((item) => item.task?.id === receipt.task.id
      && item.task?.state_changed_at === receipt.task.state_changed_at);
    const existing = this.ledger.receipts.find((item) => item.id === receipt.id);
    const original = existing ?? sameState;
    let message = this.ledger.messages.find((item) => item.type === "task.ready" && item.key === original?.id);
    if (sameState && !existing) {
      if (!message) return { decision, request: null, message: null };
      receipt = { ...receipt, id: original!.id };
    }
    if (sameState && message) {
      const previousCase = this.ledger.cases.find((item) => item.message?.ref === message.id);
      const completed = previousCase && (this.ledger.decisions.some((item) => item.case_ref === previousCase.id)
        || this.ledger.requests.some((item) => item.case_ref === previousCase.id));
      if (completed) return { decision, request: null, message: null };
    }
    if (existing && !message) {
      return { decision, request: null, message: null };
    }

    if (!sameState) {
      const receiptDir = join(this.stateDir, "receipts");
      mkdirSync(receiptDir, { recursive: true });
      const body = JSON.stringify(receipt);
      const receiptPath = join(receiptDir, `${receipt.id}.json`);
      writeFileSync(receiptPath, body, { mode: 0o600 });
      message = {
        id: ledgerId("msg"), source: "herdr-task", key: receipt.id, type: "task.ready",
        object: { kind: "task", id: receipt.task.id },
        title: receipt.summary, data_ref: receiptPath,
        data_digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
        hops: decision.occurrence.hops, received_at: receipt.received_at,
        merge: {
          lane_key: `task:${decision.id}`, object_key: decision.occurrence.object_key,
          first_seen_at: receipt.received_at, occurrences: 1,
        },
        space_candidates: [decision.space],
      };
      this.ledger.appendMany([{ kind: "receipt", payload: receipt }, { kind: "message", payload: message }]);
      if (receipt.task?.id) {
        try {
          const releaseFolder = folder ?? await this.#taskFolder(decision);
          await (this.#options.agent?.run ?? defaultHerdrRunner)(["release", receipt.task.id, "--folder", releaseFolder, "--json"]);
        } catch (error) {
          console.error(`collie agent release failed: ${error instanceof Error ? error.message : error}`);
        }
      }
    }
    this.#tasks.set(receipt.task.id, { ...this.#tasks.get(receipt.task.id), ...receipt.task, ref: receipt.task.id, folder: folder ?? this.#tasks.get(receipt.task.id)?.folder });
    this.#projectQueue();
    const priorReceipts = this.ledger.receipts.filter((item) => item.id !== receipt.id && item.task?.id === receipt.task.id);
    if (receipt.progress?.advanced === false && priorReceipts.length) return { decision, request: null, message: null };

    const dispatch: Dispatch = { kind: "coordinator", laneKey: message!.merge.lane_key, space: decision.space, message: message! };
    // A delivery has to be checkable by someone: by the anchors its Decision demanded, or by the
    // person, who opens the proof and reads the conclusion. A review changes nothing, so it has no
    // commit and no changed file — refusing it says "cannot be checked" about something the person
    // can check. Only a missing anchor the Decision asked for, or nothing to open, is asked about.
    const required = this.#proofRequiredFor(receipt.task.id);
    const refs = (receipt.proof?.refs ?? []).filter((ref: unknown): ref is string => typeof ref === "string");
    // `commit:*` names a family of anchors, so a trailing `*` is a prefix; anything else is literal.
    const missing = required.filter((anchor) => {
      const prefix = anchor.endsWith("*") ? anchor.slice(0, -1) : anchor;
      return !refs.some((ref) => ref.startsWith(prefix));
    });
    const openable = typeof receipt.proof?.id === "string" && receipt.proof.id.trim() !== "";
    if (missing.length || !openable) {
      const reason = missing.length
        ? `交付缺少 Decision 约定的凭据：${missing.join("、")}`
        : "交付里没有可以打开的凭据";
      const request = this.ledger.append("request", systemQuestion(
        dispatch, this.#at(), `${receipt.task.id} ${reason}`, decision.case_ref ?? null,
        // Named, so the question composes into the Task's own Work item instead of standing
        // beside it as a second thing to answer.
        { task_ref: receipt.task.id, receipt_ref: receipt.id },
      ));
      const asked = { decision: null, request, message: null };
      this.#notifyResult(asked);
      this.#projectQueue();
      return asked;
    }
    const previousCase = this.ledger.cases.findLast((item) => item.message?.ref === message!.id);
    const persistedDecision = this.ledger.decisions.find((item) => item.case_ref === previousCase?.id) ?? null;
    const persistedRequest = this.ledger.requests.find((item) => item.case_ref === previousCase?.id) ?? null;
    let result: CoordinatorResult;
    if (previousCase && (persistedDecision || persistedRequest)) {
      result = { decision: persistedDecision, request: persistedRequest, message: null };
    } else {
      const decide = this.#options.decide ?? (this.#options.coordinator
        ? async (job: Json) => this.#decideWithCoordinator(job, decision.space)
        : () => ({
          decision: {
            why: "任务已 ready，等待人验收",
            actions: [{ kind: "noop", risk_tags: [] }],
            run: { kind: decision.run?.kind ?? "build", task_ref: receipt.task.id },
          },
          request: null,
          message: null,
        }));
      result = await this.#coordinate(dispatch, {
        ledger: this.ledger, ruleset: this.#options.ruleset, catalog: this.collaboration.catalog(), decide,
        origin: decision.origin, policy: this.#policy(decision.space),
        ...(this.#options.now ? { now: this.#options.now } : {}),
        ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
      });
    }
    if (result.decision?.actions?.some((action: Json) => action.kind === "spawn_task")) {
      throw new Error("a ready receipt must continue the same task, not spawn another");
    }
    return this.#executeResult(result, dispatch, false, Boolean(existing));
  }


  /** Optional directory intake; source adapters write one immutable Event JSON per file. */
  async drain(directory: string): Promise<Json[]> {
    mkdirSync(directory, { recursive: true });
    const decisions = [];
    for (const name of readdirSync(directory).filter((name) => name.endsWith(".json")).sort()) {
      const path = join(directory, name);
      const event = JSON.parse(readFileSync(path, "utf8"));
      // A file dropped here is an outside party: its body must be a file Collie itself wrote.
      assertBodyInside(this.stateDir, event);
      decisions.push(...await this.process(event));
      renameSync(path, `${path}.done`);
    }
    return decisions;
  }
}

if (import.meta.main) {
  const stateDir = process.env.HERDR_INBOX_STATE ?? join(homedir(), ".local", "state", "collie");
  const rulesetPath = process.env.HERDR_INBOX_RULESET ?? join(stateDir, "ruleset.json");
  const configDir = join(homedir(), ".config", "collie");
  const workspacesPath = join(configDir, "workspaces.json");
  const coordinatorPath = join(configDir, "coordinator.json");
  const service = new CollieService({
    stateDir,
    configDir,
    ruleset: JSON.parse(readFileSync(rulesetPath, "utf8")),
    coordinator: { settingsPath: coordinatorPath },
  });
  // Collie reads its own workspaces.json; keep it current from Herdr's core API before serving.
  await service.refreshSpaces();
  // A socket from an older build is not an API any more: drop it so nothing keeps looking for one.
  rmSync(join(stateDir, "service.sock"), { force: true });
  // One HTTP API for everything: the CLI's command routes and the ingress route. The service
  // writes where it listens, so the CLI and the Settings page can find it.
  const apiPort = Number(process.env.COLLIE_API_PORT ?? 8787);
  const apiHost = process.env.COLLIE_API_HOST ?? "127.0.0.1";
  const api = startApiServer(service, apiPort, apiHost);
  api.on("error", (error: Error) => console.error(`collie API could not listen on ${apiHost}:${apiPort}: ${error.message}`));
  service.listener = { host: apiHost, port: apiPort };
  // `code_mtime` is the code this process loaded: a service started before an install is stale.
  let codeMtime = 0;
  try { codeMtime = statSync(process.argv[1]).mtimeMs; } catch { /* an unknown entry path */ }
  writeFileSync(join(stateDir, "api.json"), `${JSON.stringify({ host: apiHost, port: apiPort, at: Date.now(), code_mtime: codeMtime })}\n`, { mode: 0o600 });
  if (!["127.0.0.1", "::1", "localhost"].includes(apiHost)) {
    console.error(`collie API is on ${apiHost}: its command routes are reachable from the network; keep it on loopback or put an authenticating gateway in front`);
  }
  console.error(`collie API listening on http://${apiHost}:${apiPort}`);
  const incoming = join(stateDir, "incoming");
  let draining = false;
  const drain = async () => {
    if (draining) return;
    draining = true;
    try { await service.drain(incoming); }
    catch (error) { console.error("collie intake failed:", error instanceof Error ? error.message : error); }
    finally { draining = false; }
  };
  await drain();
  await service.tickTasks();
  setInterval(() => { service.tickTasks().catch((error) => console.error(`collie task tick failed: ${error}`)); }, 15_000);
  // A pasted token is validated as soon as it lands, not on the next task tick.
  setInterval(() => {
  }, 2_000);
  setInterval(drain, 1000);
  console.error(`collie service ready: ${incoming}`);
}
