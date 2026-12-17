import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { Ingress, type Dispatch } from "../kernel/ingress.ts";
import { Ledger, ledgerId } from "../kernel/ledger.ts";
import type { Database } from "bun:sqlite";
import { openLedger } from "../plugins/state/ledger.ts";
import { dumpState, openStateDb } from "../plugins/state/db.ts";
import { bodiesOnDisk, importBodies } from "../plugins/state/content.ts";
import { importDatabase, importState, migrateState } from "../plugins/state/migrate.ts";
import { humanMessage } from "../kernel/message.ts";
import { assertRepodir, coordinate, recordOnlyRequest, systemQuestion, type CoordinateOptions, type CoordinatorResult } from "../kernel/coordinator.ts";
import { factRef, parseFactRef } from "../kernel/message-shape.ts";
import { briefText } from "../kernel/brief.ts";
import { argvFor } from "../core/agents.js";
import {
  spawnHerdrTask, waitForHerdrReceipt, herdrTaskSnapshot, type HerdrAgentOptions, type TaskRunner,
} from "../plugins/agent/herdr.ts";
import { deliverGitlab } from "../plugins/delivery/gitlab.ts";
import { deliverGithub } from "../plugins/delivery/github.ts";
import { deliverIm } from "../plugins/delivery/im.ts";
import type { DeliveryRunner } from "../plugins/delivery/common.ts";
import { startApiServer } from "./answer-server.ts";
import { CollaborationRegistry } from "./collaboration.ts";
import { coordinatorConfig, enqueueCoordinatorJob, runCoordinator, type CoordinatorRunner } from "../plugins/agent/coordinator.ts";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { approvalError, pendingRequest } from "../protocol/invariants.mjs";
import { loadProtocol } from "../protocol/validate.mjs";
import publicTaskCommands from "../protocol/task-commands.json" with { type: "json" };
import { argValue } from "../kernel/args.ts";
import { isoMs } from "../kernel/time.ts";
import { originInfo, queueFacts } from "../kernel/projection.ts";
import { roleProfile } from "../kernel/settings.ts";
import { notify, readOutcome, readSettings, settingsPath, takeNotifications, writeOutcome } from "../plugins/state/files.ts";
import { readIngress, writeLanes } from "../plugins/state/ingress.ts";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";
import { loadObjects, recordObject } from "../plugins/task/objects.ts";
import { replyInput } from "./reply-input.ts";
import { projectMessage } from "../kernel/message-shape.ts";
import { intakeEvent } from "./intake.ts";
import { judge, needsSpaceChoice, relevanceRefusal, type RelevanceRules, type Verdict } from "../kernel/pipeline.ts";
import { sampleMachine } from "../plugins/machine/sample.ts";
import { keepSecret, NAME as SECRET_NAME } from "./vault.ts";
import { APP_KEY_PATTERN, credentialOf, keyHash, loadIngressConfig } from "./ingress-config.ts";
import { countActivity, emptyClientActivity, emptySourceActivity, readActivity, writeActivity } from "./activity.ts";
import { parseEvery, pollSource, type Fetcher } from "./poll.ts";
import { readPollState, rememberSightings, writePollState, type Sighting } from "./poll-state.ts";
import { checkConnection, checkRepo, type Check, type ConnectionCheck, type FetchLike } from "./verify.ts";
import { loadSpaceRegistry, spaceList as spaceListOf, type SpaceRegistry } from "./spaces.ts";
import { defaultRuntimeRunner, runtimeJson, type RuntimeRunner } from "../plugins/runtime/runner.ts";
import { liveTerminals } from "../plugins/herdr/terminals.ts";
import { storeFiles, storeRoot } from "../plugins/task/store.ts";
import { artifactsDir } from "../plugins/task/artifacts.ts";
import { listTasks } from "./flows/task-list.ts";
import { showTask } from "./flows/task-show.ts";
import { editFlagsFromArgv, editTask } from "./flows/task-edit.ts";
import { addFlagsFromArgv, addTask } from "./flows/task-add.ts";
import { statusTask } from "./flows/task-status.ts";
import { readyTask } from "./flows/task-ready.ts";
import { completeTask, releaseTask } from "./flows/task-complete.ts";
import { startFlagsFromArgv, startTask } from "./flows/task-start.ts";
import { rmTask } from "./flows/task-rm.ts";
import { configTask } from "./flows/task-config.ts";
import { switchFlagsFromArgv, switchTask } from "./flows/task-switch.ts";
import { newWatchState, watchAgents } from "./flows/task-watch.ts";
import { tickRunnable } from "./flows/task-tick.ts";
import { archivePass, endDonePass, lostLogsPass, memoryGuard, stopSchedulerPass } from "./flows/task-passes.ts";
import { browserPass } from "./flows/browser.ts";
import { automationsRound } from "./flows/automations.ts";
import * as commands from "./commands.ts";
import { autopilotPass } from "./flows/autopilot.ts";
import { homePass } from "./flows/home.ts";
import { newsPass } from "./flows/task-news.ts";
import { retryPass } from "./flows/task-retry.ts";
import { sessionNote } from "../plugins/agent/assistant-settings.ts";
import { backupPass, restoreSpaces } from "../plugins/backups/state.ts";
import { askedCommand, ownCommand } from "../kernel/allow.ts";
import { askCard } from "../plugins/herdr/ask.ts";
import { restartCoordinator } from "../plugins/herdr/restart.ts";
import { notReal } from "../plugins/runtime/env.ts";
import { sendAlert } from "../plugins/herdr/alert.ts";
import { directory, tell } from "../plugins/machines/assistants.ts";
import { machinesPass } from "../plugins/machines/pass.ts";
import { defaultSh, probeNode, reach, reachView } from "../plugins/machines/reach.ts";
import { revivePass } from "./flows/task-revive.ts";
import { machineHold } from "../plugins/machine/sample.ts";
import { machineOf } from "../plugins/herdr/launch.ts";
import { LABELS } from "../kernel/labels.ts";
import {
  DEFAULT_POLICY, isPushedCopy, knownSpaces, layerObject, machineKey, MACHINE_KEYS, normalizeCoordinatorRunner, NOTIFY_KEYS, POLICY_MAX,
  resolveCoordinator, resolveMachine, resolveNotify, resolvePolicy, resolveRoleRunner, resolveTaskStore, setCoordinatorRunner,
  setMachineKey, setNotifyKey, setPolicy, setRoleRunner, setTaskStoreKey, TASK_STORE_KEYS,
} from "../kernel/settings-model.ts";

const protocol = await loadProtocol(resolve(new URL("../protocol", import.meta.url).pathname));
type Json = Record<string, any>;

// One lane is silent for this long after a judgment that produced nothing to do.
const LANE_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * One turn at a time over the task stores. A list is held for as long as its pass runs — a list
 * with tasks stays open while every task's terminals are read — and a second flock in this process
 * would block the whole event loop, so the store refuses it. Callers take turns instead: the tick,
 * the watcher, a read and a spawn never hold one list at the same time. A path that already holds
 * the turn (a pass that asks the task command itself) runs on: it must not queue behind itself.
 */
const inStoreTurn = new AsyncLocalStorage<true>();
let storeTurn: Promise<unknown> = Promise.resolve();
function withStoreTurn<T>(body: () => Promise<T>): Promise<T> {
  if (inStoreTurn.getStore()) return body();
  const run = storeTurn.then(() => inStoreTurn.run(true, body), () => inStoreTurn.run(true, body));
  storeTurn = run.then(() => {}, () => {});
  return run;
}
// The same FYI is told once per window, then only counted.
const FYI_WINDOW_MS = 60 * 60 * 1000;
// The Space folder's own guide, budgeted in bytes: a CJK guide at 1200 characters is ~3.6 KB.
const WORKSPACE_GUIDE_BYTES = 800;

const execFileAsync = promisify(execFile);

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

export type WorkspaceConfig = { folder: string; cli?: string };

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
  /** Where the page's settings snapshot is written; the state directory unless told otherwise. */
  settingsFilesDir?: string;
  runtime?: { run?: RuntimeRunner };
  /** The page's connection checks; a test hands in its own fetch. */
  check?: { fetch?: FetchLike };
  /** Polling a source; a test hands in the items instead of reaching the provider. */
  poll?: { fetchItems?: Fetcher };
  /** What this machine reports about itself; a test hands it in instead of reading the machine. */
  machine?: { health?: () => Json | null };
  /** The task store the ported task layer reads; without it a task command says it has none. */
  taskStore?: { dir?: string };
}

export class CollieService {
  readonly ledger: Ledger;
  /** What the service keeps between runs: one database, opened with its schema. */
  readonly db: Database;
  readonly ingress: Ingress;
  readonly stateDir: string;
  readonly configDir: string;
  readonly collaboration: CollaborationRegistry;
  readonly settingsFilesDir: string;
  /** What the last settings write did, for the page's snapshot. */
  #lastWrite: { at: number; ok: boolean; keys: string[]; error?: string } | null = null;
  /** The Spaces Collie may act in; an explicit option stands in for workspaces.json. */
  spaces: SpaceRegistry;
  spacesAt = 0;
  /** Where this service's API listens, once it has started; null when it has not. */
  listener: { host: string; port: number } | null = null;
  /** What the last check said about each connection and each repository, kept for the page. */
  #checks: { connections: Record<string, ConnectionCheck>; repos: Record<string, Check> } = { connections: {}, repos: {} };
  #checksAt = 0;
  /** Which check round is the newest: an older round that finishes late must not publish. */
  #checksRound = 0;
  #secretsError: { connection?: string; error: string } | null = null;
  readonly #options: CollieServiceOptions;
  readonly #tasks = new Map<string, Json>();
  /** A lane flush is judging and spawning; a tick that finds one running leaves the lanes to it. */
  #lanesFlushing = false;

  #watch = newWatchState();

  constructor(options: CollieServiceOptions) {
    this.#options = options;
    this.stateDir = resolve(options.stateDir);
    this.configDir = resolve(options.configDir ?? join(homedir(), ".config", "collie"));
    this.collaboration = options.collaboration ?? new CollaborationRegistry(this.configDir);
    // A Space is its id; several Spaces may share one folder. Collie's own workspaces.json is a
    // mirror of Herdr's Spaces, and an explicit option stands in for it.
    this.spaces = loadSpaceRegistry(this.configDir, options.workspaces as Record<string, Json> | undefined);
    this.settingsFilesDir = resolve(options.settingsFilesDir ?? options.stateDir);
    mkdirSync(this.settingsFilesDir, { recursive: true });
    mkdirSync(this.stateDir, { recursive: true });
    mkdirSync(this.configDir, { recursive: true });
    // One database holds what the service keeps between runs. What an older Collie kept as files
    // comes in the first time: its history when this database holds none, and every task list it
    // does not hold yet.
    this.db = openStateDb(this.stateDir);
    const imported = migrateState(this.db, this.stateDir, this.#options.taskStore?.dir);
    if (imported.history || imported.lists || imported.artifacts || imported.lanes || imported.passes || imported.notifications || imported.objects) {
      console.error(`collie: imported ${imported.history} history entries, ${imported.lists} task lists, ${imported.artifacts} artifact lists, `
        + `${imported.lanes} lanes, ${imported.passes} passes' state, ${imported.notifications} notifications and ${imported.objects} task objects into ${join(this.stateDir, "state.db")}`);
    }
    for (const name of imported.skipped) console.error(`collie: ${name} could not be read as a task list; it is left as a file`);
    // Bodies an older Collie wrote next to the ledger are moved into the facts that carry them.
    if (bodiesOnDisk(this.stateDir)) {
      const bodies = importBodies(this.db, this.stateDir);
      console.error(`collie: moved ${bodies.moved} message bodies into ${join(this.stateDir, "state.db")}`
        + (bodies.left.length ? `; ${bodies.left.length} could not be verified and are left on disk` : ""));
    }
    this.ledger = openLedger(this.db, join(this.stateDir, "state.db"));
    this.ingress = new Ingress();
    // The lanes are rows and the dedupe table is the event facts: a restart continues where it was.
    this.ingress.restore(readIngress(this.db));
    this.#seedPolicy();
    // The Settings page reads this when the window cannot run the CLI. At boot it is seeded without
    // the health probe, so starting the service runs nothing but its own bookkeeping.
    void this.refreshSettingsSnapshot(false);
  }

  /** Where the settings file the page reads and writes is; the service's own reader decides. */
  #settingsPath(): string {
    return this.#options.settingsPath ?? join(this.configDir, "settings.json");
  }

  #coordinatorPath(): string {
    return this.#options.coordinator?.settingsPath ?? join(this.configDir, "coordinator.json");
  }

  /** Every Space the page can pick: those with a layer of their own, and those Collie acts in. */
  #taskStoreTargets(): string[] {
    return [...new Set([...knownSpaces(this.#taskSettings()), ...Object.keys(this.#options.workspaces ?? {})])].sort();
  }

  /** Everywhere's Coordinator runner and role runners, each with its layer and whether Everywhere
   *  sets it: what the Settings page's Collaboration tab shows. */
  collaborationView(): Json {
    const asMap = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : {});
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

  /** The same snapshot the page reads, over the API instead of the file. */
  settingsSnapshot(): Json {
    try {
      return JSON.parse(readFileSync(join(this.settingsFilesDir, "settings-snapshot.json"), "utf8"));
    } catch { return null; }
  }

  /** What the page shows when it cannot ask: every scope, the machines, the collaboration, the
   *  ingress and the policy cap, in one file. A snapshot that cannot be written leaves the last. */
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
   * Set or clear one setting at one layer. A null value deletes the key, so the field inherits
   * again. Writes are refused on a copy pushed from another machine and for a Space on a remote
   * machine: the settings file belongs to the machine whose window set it.
   */
  async writeWorkspaceSetting(input: {
    file?: string; layer: string; space?: string; machine?: string;
    kind: string; role?: string; key?: string; value?: unknown;
    source?: string; client?: string;
  }): Promise<Json> {
    // Ingress connections, sources and clients are not layered: they are one file's three maps.
    if (input.kind === "ingress") return await this.writeIngressConfig(input as { connection?: string; source?: string; app?: string; value?: Json | null; every?: string });
    const layer = input.layer as "everywhere" | "machine" | "space";
    if (!["everywhere", "machine", "space"].includes(layer)) throw new Error(`unknown layer: ${input.layer}`);
    const where = { layer, space: input.space ?? null, machine: input.machine ?? null };
    const readBack = { space: layer === "space" ? where.space ?? undefined : undefined };
    const settings = this.#taskSettings();
    try {
      if (input.machine && input.machine !== machineKey(settings)) {
        throw new Error(`${input.machine} is another machine: its settings are changed where its window is.`);
      }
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
    } catch (error) {
      this.#lastWrite = { at: Date.now(), ok: false, keys: [input.key ?? input.kind], error: error instanceof Error ? error.message : String(error) };
      void this.refreshSettingsSnapshot();
      throw error;
    }
    this.#lastWrite = { at: Date.now(), ok: true, keys: [input.key ?? input.kind] };
    void this.refreshSettingsSnapshot();
    return this.workspaceSettings(readBack);
  }

  /** Settings writes role/playbook files, then asks the running service to read them again. */
  reloadCollaboration(): Json {
    this.collaboration.reload();
    return this.collaboration.snapshot();
  }

  #projectIngress(): void {
    writeLanes(this.db, this.ingress);
  }

  #at(): string {
    return (this.#options.now ?? (() => new Date()))().toISOString();
  }

  #readOutcome(kind: "reply" | "commit" | "ticket", turnId: string): Json | null {
    return readOutcome(this.db, kind, turnId);
  }

  #writeOutcome(kind: "reply" | "commit" | "ticket", turnId: string, outcome: Json): void {
    writeOutcome(this.db, kind, turnId, outcome);
  }

  #bindLane(decision: Json, fallback?: string): void {
    let laneKey = decision.supersedes_ref ? this.ingress.laneForDecision(decision.supersedes_ref) : null;
    if (!laneKey && decision.run?.task_ref) {
      for (const candidate of [...this.ledger.ofTask("decision", decision.run.task_ref)].reverse()) {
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
    return originInfo(this.ledger, fact);
  }

  #rememberTasks(groups: unknown, reconcile = false): void {
    if (!Array.isArray(groups)) return;
    // The store is the truth: a Task a store no longer reports is gone, and keeping it here put
    // removed Tasks in the Inbox forever. Only a store that reported is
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

  #storeFolders(): Set<string> {
    const folders = new Set<string>();
    for (const data of storeFiles(storeRoot(this.#options.taskStore?.dir, this.db))) {
      if (typeof data.folder === "string" && data.folder) folders.add(data.folder);
    }
    return folders;
  }

  #queueFacts(): Json {
    return queueFacts({ ledger: this.ledger, tasks: this.#tasks.values(), at: this.#at() });
  }

  /** What is waiting to be told, taken: the Inbox shows each once. */
  takeNotifications(): Json {
    return { notifications: takeNotifications(this.db) };
  }

  #notify(id: string, title: string, body: string, space: string | null, kind: "task" | "request"): void {
    const settings = resolveNotify(this.#taskSettings(), { space });
    // This device shows nothing at all when its alerts are off.
    if (settings.alerts.value === false) return;
    // A Task always alerts; what the Space's Coordinator pushes follows its Notify level.
    if (kind === "request" && settings.level.value === "off") return;
    notify(this.db, id, title, body);
  }

  /** Something that needed no judgment, told once per window and then only counted. */
  #notifyFyi(source: string, objectKey: string, title: string, body: string, space: string | null, at: string): void {
    const settings = resolveNotify(this.#taskSettings(), { space });
    if (settings.alerts.value === false) return;
    const id = `fyi-${createHash("sha256").update(`${source}:${objectKey}`).digest("hex").slice(0, 16)}`;
    // The window it counts in is the fyi pass's own state; what the Inbox shows is a notification,
    // the latest words for this id while it waits.
    const windows = readPassState(this.db, "fyi");
    const previous = (windows[id] ?? null) as Json | null;
    const withinWindow = previous !== null && Date.parse(at) - Date.parse(String(previous.last_seen)) <= FYI_WINDOW_MS;
    const record = withinWindow
      ? { ...previous, count: Number(previous!.count ?? 1) + 1, last_seen: at }
      : { id, title, count: 1, first_seen: at, last_seen: at };
    windows[id] = record;
    writePassState(this.db, "fyi", windows);
    notify(this.db, id, title, `${body}（${record.count} 次，${record.first_seen} 起）`, {
      replace: true, extra: { count: record.count, first_seen: record.first_seen, last_seen: record.last_seen },
    });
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

  /** What a source declared it wants and refuses; nothing here is inferred. */
  #rulesFor(source: string): RelevanceRules | undefined {
    const declared = loadIngressConfig(this.configDir).sources[source];
    if (!declared) return undefined;
    return {
      ...(declared.include ? { include: declared.include } : {}),
      ...(declared.exclude ? { exclude: declared.exclude } : {}),
    };
  }

  /** A Message a rule refuses never becomes a Case: the lane closes and the person is told once. */
  #dismiss(message: Json, reason: string, laneKey: string, space: string | null, at: string, opened: boolean): void {
    const source = String(message.source ?? "event");
    if (opened) this.ingress.completeLane(laneKey, at, LANE_COOLDOWN_MS);
    this.#notifyFyi(source, String(message.merge?.object_key ?? laneKey), "不处理这条消息", `${source} · ${reason}`, space, at);
  }

  /** The one event boundary: the pipeline judges the Message, the service records and executes. */
  async handleEvent(event: Json, rules?: RelevanceRules): Promise<{ status: string; event: Json; results: CoordinatorResult[] }> {
    const verdict = judge(event, (message) => this.ingress.ingest(message), { rules: rules ?? this.#rulesFor(String(event.source ?? "")) });
    if (verdict.stage === "validate") throw new Error(verdict.reasons.join("; "));
    this.ledger.append("event", verdict.message);
    this.#projectIngress();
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
    const receipt = taskRef ? this.ledger.ofTask("receipt", taskRef).at(-1) ?? null : null;
    return {
      decision_id: decision.id, space: decision.space,
      ticket_ref: taskRef, task_ref: taskRef,
      task_state: this.#tasks.get(taskRef)?.state ?? receipt?.task?.state ?? null,
      playbook: decision.playbook?.name ?? null,
      kind: decision.run?.kind ?? "build", why: decision.why,
      decided_by: decision.decided_by, decided_at: decision.decided_at,
    };
  }

  /**
   * What one scope runs on, read through the one resolver: every task-store key with the value in
   * force, the layer it came from, and whether the picked scope sets it itself. No space names
   * beyond the one asked for; the page never reads settings.json itself.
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
    const withOwn = (resolved: Json, own: Json, keys: readonly string[]): Json => Object.fromEntries(keys.map((key) => [key, {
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

  #health: { at: number; value: Json | null } | null = null;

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

  /** This machine's CPU, memory and disks, read here and kept for half a minute; nothing is stored,
   *  and nothing is run outside the process. */
  async #machineHealth(): Promise<Json | null> {
    const now = Date.now();
    if (this.#health && now - this.#health.at < 30_000) return this.#health.value;
    let value: Json | null = null;
    try { value = this.#options.machine?.health ? this.#options.machine.health() : sampleMachine(homedir()) as unknown as Json; }
    catch { value = null; }
    this.#health = { at: now, value };
    return value;
  }

  /**
   * Keep a secret in this machine's vault by name: the file `collie secret` and chat's ask card
   * use. Nothing here ever returns a value.
   */
  async writeSecret(input: { name?: string; value?: string; why?: string; connection?: string }): Promise<Json> {
    const name = String(input.name ?? "");
    const value = String(input.value ?? "");
    if (!SECRET_NAME.test(name)) throw new Error("a secret needs a name like an environment variable: letters, digits and _");
    if (!value) throw new Error("a secret needs a value");
    const connectionName = String(input.connection ?? "");
    if (connectionName && !loadIngressConfig(this.configDir).connections[connectionName]) throw new Error(`no connection ${connectionName}`);
    keepSecret(name, value, typeof input.why === "string" ? input.why : undefined);
    this.#secretsError = null;
    if (connectionName) await this.writeIngressConfig({ connection: connectionName, value: { token_ref: name } });
    return { ok: true, name };
  }

  #writeJson(path: string, value: Json): void {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  }

  /** An event no Space owns: told once per source and subject, so a poll's refusals are visible. */
  #notifyUnattributed(input: Json): void {
    const source = String(input.source ?? "external");
    const key = String(input.native_id ?? input.key ?? input.subject ?? "unknown");
    const id = `unattributed-${createHash("sha256").update(`${source}:${key}`).digest("hex").slice(0, 16)}`;
    this.#notify(id, "事件没有 space 归属", `${source} · ${String(input.event ?? input.type ?? "event")} · ${String(input.subject ?? key)}`, null, "task");
  }

  /**
   * Read every source that is due, once. What a poll saw is remembered only once the pipeline has
   * taken the Message, so a judgment that threw does not make the next poll call it unchanged.
   */
  async pollSources(force?: string): Promise<Json> {
    const config = loadIngressConfig(this.configDir);
    const activity = readActivity(this.db);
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
        connection, source, token, stateDir: this.stateDir, db: this.db, now, every: config.poll?.every,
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
          const sighting = seen.get(event.object.id);
          if (sighting) accepted.push(sighting);
        } catch (error) {
          result.errors.push(`${event.key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const rememberedState = readPollState(this.db, name);
      rememberSightings(rememberedState, accepted);
      writePollState(this.db, name, rememberedState);
      record.counts.refused += result.refused.length;
      record.last_error = result.errors.length ? result.errors.join("; ").slice(0, 500) : null;
      state[name] = record;
      polled[name] = { events: result.events.length, refused: result.refused.length, errors: result.errors };
    }
    writeActivity(this.db, activity);
    // The page reads the snapshot: a poll that just ran must show up there without waiting.
    await this.refreshSettingsSnapshot();
    return { polled };
  }

  /** The Spaces Collie may act in, sorted: what the page's Space picker lists. */
  spaceList(): Json[] {
    return spaceListOf(this.spaces);
  }

  /** Whether the vault holds each connection's token and whether the API takes it, and whether
   *  each source's first repository can be read. Nothing here ever returns a token. Whether a
   *  round ran: a caller that has to rewrite what the page reads does it only then. */
  async refreshChecks(force = false): Promise<boolean> {
    const now = (this.#options.now ?? (() => new Date()))();
    if (!force && now.getTime() - this.#checksAt < 300_000) return false;
    this.#checksAt = now.getTime();
    // A round reads the config before it awaits the providers, and a save can start a newer round
    // while this one is still asking. Only the newest round publishes: an older one that finished
    // late would put the page back to what the config said before the save.
    this.#checksRound += 1;
    const round = this.#checksRound;
    let config;
    try { config = loadIngressConfig(this.configDir); } catch { return false; }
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
    if (round !== this.#checksRound) return false;
    this.#checks = { connections, repos };
    return true;
  }

  /** Everything the page shows about ingress: the three maps of the file, the pace, the last
   *  checks, what polling has seen, and where the TCP listener is. */
  ingressView(): Json {
    try {
      const config = loadIngressConfig(this.configDir);
      return {
        connections: config.connections, sources: config.sources, apps: config.apps,
        poll: config.poll, checks: this.#checks, secrets_error: this.#secretsError,
        activity: readActivity(this.db), listener: this.listener,
      };
    } catch {
      return {
        connections: {}, sources: {}, apps: {}, poll: {}, checks: { connections: {}, repos: {} },
        activity: { sources: {}, clients: {} }, listener: null,
      };
    }
  }

  /** Every app: the key's prefix, never the key, the Space it may file into, and what it has sent. */
  appList(): Json {
    const config = loadIngressConfig(this.configDir);
    const activity = readActivity(this.db).clients;
    return {
      apps: Object.entries(config.apps).map(([name, app]) => ({
        name, key_prefix: app.key_prefix ?? null, space: app.space ?? null, enabled: app.enabled !== false,
        activity: activity[name] ?? null,
      })),
    };
  }

  /** What one app did, for the Push page: counts, the last event and the last refusal. */
  recordAppActivity(name: string, status: string, error: string | null = null): void {
    const activity = readActivity(this.db);
    const record = activity.clients[name] ?? emptyClientActivity();
    countActivity(record, status);
    record.last_event_at = this.#at();
    record.last_error = error;
    activity.clients[name] = record;
    writeActivity(this.db, activity);
  }

  /** Mint an app key. The plaintext is returned once; only its hash and prefix are kept. */
  async createApp(input: { name?: string; space?: string; key?: string }): Promise<Json> {
    const name = String(input.name ?? "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error("invalid app name");
    const space = String(input.space ?? "").trim();
    if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(space)) throw new Error("an app names the Space it may file into");
    if (loadIngressConfig(this.configDir).apps[name]) throw new Error(`app ${name} already exists`);
    const key = input.key ?? `collie_sk_${randomBytes(24).toString("base64url")}`;
    await this.writeIngressConfig({ app: name, value: { key, space } });
    return { app: name, space, key, key_prefix: key.slice(0, 16) };
  }

  async rotateApp(name: unknown): Promise<Json> {
    const app = String(name ?? "").trim();
    const config = loadIngressConfig(this.configDir);
    if (!config.apps[app]) throw new Error(`unknown app ${app}`);
    const key = `collie_sk_${randomBytes(24).toString("base64url")}`;
    await this.writeIngressConfig({ app, value: { key } });
    return { app, key, key_prefix: key.slice(0, 16) };
  }

  async removeApp(name: unknown): Promise<Json> {
    const app = String(name ?? "").trim();
    if (!loadIngressConfig(this.configDir).apps[app]) throw new Error(`unknown app ${app}`);
    await this.writeIngressConfig({ app, value: null });
    return { app, removed: true };
  }

  /**
   * Ingress connections, sources and clients are not layered: they are one file's three maps.
   * An app's key is hashed on the way in — the file keeps a hash and a prefix, never the key.
   */
  async writeIngressConfig(input: { connection?: string; source?: string; app?: string; value?: Json | null; every?: string }): Promise<Json> {
    const path = join(this.configDir, "sources.json");
    let current: Json = {};
    try {
      current = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      // No file yet, or one that is not JSON: it starts empty.
    }
    const asMap = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : {});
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
    // The person who just saved is waiting: check before this answers, so the page's next read is
    // current. Nothing waits for a tick.
    await this.refreshChecks(true);
    await this.refreshSettingsSnapshot();
    return next;
  }

  async inboxSnapshot(): Promise<Json> {
    const run = this.#runner();
    const groups = await this.#listAll();
    // The only full list: every store this machine has. It is the one view allowed to remove.
    this.#rememberTasks(groups, true);
    const queue = this.#queueFacts();
    return {
      ...queue,
      task_groups: groups,
      receipts: this.receiptList(),
      deliveries: this.ledger.deliveries,
      decision_history: this.ledger.history("decision"),
      replies: this.ledger.ofType("message", "human.reply"),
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

  #run(): RuntimeRunner {
    return this.#options.runtime?.run ?? defaultRuntimeRunner;
  }

  /** What the command adapters need from this service. */
  /** `collie service migrate`: what the files beside the database still hold, imported now. */
  stateMigrate(): Json {
    return migrateState(this.db, this.stateDir, this.#options.taskStore?.dir);
  }

  /** `collie service restore <file>`: the database becomes what a dump holds. */
  stateImport(dump: Json): Json {
    // `collie service export` prints the tables themselves; a backup's JSON holds them under
    // `tables`, and a backup round's snapshot is the database itself, which the CLI hands over by path.
    const rows = typeof dump?.database === "string"
      ? importDatabase(this.db, dump.database)
      : importState(this.db, dump?.tables ?? dump);
    // What this process holds is what it loaded at boot: the lanes are rows now, and the next
    // projection would write the old ones back.
    this.ingress.restore(readIngress(this.db));
    return { rows };
  }

  /** The body a Message ref names (`collie message read`): what the fact holds, and whether it is
   *  still the body the Message's digest says. One fact, by its identity. */
  messageRead(ref: string): Json {
    const named = parseFactRef(ref);
    if (!named) throw new Error(`${ref} is not a message ref; a Message carries one like collie:fact:message:msg_…`);
    const fact = this.ledger.factOf(named.kind, named.id);
    if (!fact) throw new Error(`no ${named.kind} ${named.id}`);
    const content = typeof fact.content === "string" ? fact.content : JSON.stringify(fact);
    const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
    // A Message or an Event records the digest of its own body. A Receipt does not: the Message
    // that points at it recorded it, under that Receipt's id.
    const expected = typeof fact.data_digest === "string" ? fact.data_digest
      : (this.db.query("SELECT json_extract(body, '$.data_digest') AS digest FROM facts WHERE kind = 'message' AND key = ? ORDER BY seq DESC LIMIT 1").get(named.id) as { digest: string | null } | null)?.digest ?? null;
    const verdict = expected === null ? "no digest was recorded for this body"
      : digest === expected ? "sha256 matches the Message" : `sha256 ${digest} is not the ${expected} the Message says`;
    return { ref, kind: named.kind, id: named.id, digest, matches: expected === null ? null : digest === expected, content, text: `${content}\n${verdict}` };
  }

  /** `collie service export`: every table, as it is kept. */
  stateDump(): Json {
    return dumpState(this.db);
  }

  #commands(): commands.CommandContext {
    return {
      run: this.#run(),
      now: this.#options.now ? this.#options.now().getTime() : Date.now(),
      db: this.db,
      ...(this.#options.taskStore ? { taskStore: this.#options.taskStore } : {}),
    };
  }

  async #runtimeJson(file: string, args: string[]): Promise<Json> {
    return runtimeJson(this.#run(), file, args);
  }

  async status(): Promise<Json> {
    const [core, app, listed] = await Promise.all([
      this.#runtimeJson("hc", ["server", "status"]).catch(() => null),
      this.#runtimeJson("herdr-app", ["status"]).catch(() => null),
      this.#runtimeJson("hc", ["ls", "--json"]).catch(() => ({ terminals: [] })),
    ]);
    const coordinators = (listed?.terminals ?? []).filter((terminal: Json) => {
      const labels = terminal.labels ?? {};
      return labels[LABELS.role] === "coordinator" || labels[LABELS.inbox] === "true";
    }).map((terminal: Json) => {
      const labels = terminal.labels ?? {};
      return { address: terminal.address, state: terminal.state, space: labels[LABELS.coordinatorSpace] ?? labels[LABELS.space] };
    });
    return {
      root: this.stateDir,
      service: { running: true, pid: process.pid, state_dir: this.stateDir },
      core, app, coordinators,
    };
  }

  /** A backup round, now (`collie service backup`): the folder it saved, or null when nothing changed. */
  async backupNow(): Promise<Json> {
    const made = await backupPass({
      appHome: join(process.env.HOME ?? "", ".config", "herdr-app"),
      now: this.#options.now ? this.#options.now().getTime() : Date.now(),
      run: this.#run(), sh: defaultSh, notReal: notReal(), db: this.db, force: true,
    });
    return { backup: made };
  }

  async restartCoordinator(input: { terminal?: string; argv?: string[]; chat?: string; resume?: boolean }): Promise<Json> {
    if (typeof input.terminal !== "string" || !input.terminal || input.terminal.includes("/")) {
      throw new Error("local coordinator restart requires a local terminal address");
    }
    const args: string[] = [];
    let argv = input.argv;
    if (!argv) {
      const current = await this.#runtimeJson("hc", ["get", input.terminal, "--json"]);
      const labels = current.labels ?? {};
      const space = labels[LABELS.coordinatorSpace] ?? labels[LABELS.space];
      if (typeof space !== "string" || !space) throw new Error("coordinator terminal has no Space");
      const config = coordinatorConfig(this.#coordinatorSettings(), space);
      const built = argvFor({
        agent: config.cli,
        model: config.model && config.model !== "default" ? config.model : null,
        effort: config.effort ?? null,
        fast: Boolean(config.fast), perm: config.perm ?? "auto",
      }, { agent: config.cli, argv: [], session: null });
      argv = built.argv;
    }
    const home = process.env.HOME ?? "";
    const terminal = await restartCoordinator({
      terminal: input.terminal, argv: argv ?? [],
      ...(input.chat ? { chat: input.chat } : {}), ...(input.resume ? { resume: true } : {}),
      run: this.#run(), home, appHome: process.env.HERDR_APP_HOME ?? join(home, ".config", "herdr-app"),
      now: this.#options.now ? this.#options.now().getTime() : Date.now(),
    });
    return { terminal };
  }

  /** Event status for ingress clients: the durable Event and every Decision it produced. */
  eventStatus(eventId: string): Json | null {
    const event = this.ledger.factOf("event", eventId);
    if (!event) return null;
    const key = `${event.source}:${event.key}`;
    const decisions = this.ledger.decisions.filter((item) => item.event_ref === event.id || item.key === key);
    return { event, decisions };
  }

  #policy(space: string): string {
    // What this Space runs on: its own policy, else Everywhere's — which may be nothing at all.
    return resolvePolicy(this.#taskSettings(), { space: space || null }).value.slice(0, POLICY_MAX);
  }

  /** The first start fills Everywhere with Collie's own standing instructions, once. */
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

  /** The Space folder's own AGENTS.md / CLAUDE.md, truncated, with their paths. */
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

  #roleProfile(role: string, settings = this.#taskSettings()): Json {
    return roleProfile(role, settings);
  }

  #coordinatorPrompt(): string {
    const prompt = this.#options.rolePromptRef ?? this.collaboration.roles.get("coordinator")?.prompt;
    if (!prompt) throw new Error("coordinator role prompt is not installed");
    return prompt;
  }

  /** The runner a task snapshot reads through: `list` is this service's own, everything else is the
   *  task layer's own `taskCommand` (or the layer a test injects). */
  #snapshotRunner(): TaskRunner {
    const fallback = this.#runner();
    if (!this.#options.taskStore) return fallback;
    return async (args: string[]) => await withStoreTurn(async () => {
      if (args[0] === "list") {
        const settings = readSettings(settingsPath());
        const ported = await listTasks({
          root: storeRoot(this.#options.taskStore!.dir, this.db),
          all: args.includes("--all"), slim: args.includes("--slim"), archived: args.includes("--archived"),
          ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
          run: this.#run(), settings,
          machineHold: () => machineHold({ settings, home: process.env.HOME ?? "", storeDir: this.#options.taskStore!.dir }),
        });
        if (ported.ok) return ported.groups as Json;
      }
      if (args[0] === "show" && typeof args[1] === "string") {
        const settings = readSettings(settingsPath());
        const ported = await showTask({
          root: storeRoot(this.#options.taskStore!.dir, this.db),
          settings, ref: args[1], folder: argValue(args, "--folder"),
          evidence: args.includes("--evidence"),
          ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
          run: this.#run(),
        });
        if (ported.ok) return ported.view;
      }
      return fallback(args);
    });
  }

  /** The task layer this service asks: the one a test injects, else its own. Every call takes its
   *  turn over the stores, so a projection or a pass that holds a list open is waited for. */
  #runner(): TaskRunner {
    const run = this.#options.agent?.run ?? ((args: string[]) => this.#taskCommandOnce(args));
    return (args: string[]) => withStoreTurn(async () => await run(args));
  }

  #agentOptions(): HerdrAgentOptions {
    return { ...(this.#options.agent ?? {}), run: this.#snapshotRunner() };
  }

  async #coordinate(dispatch: Dispatch, options: CoordinateOptions): Promise<CoordinatorResult> {
    const tasks = await herdrTaskSnapshot(dispatch.space, {
      run: this.#snapshotRunner(),
      ...(this.#options.now ? { now: this.#options.now } : {}),
    });
    this.#rememberTasks([{ tasks: tasks.active }]);
    return coordinate(dispatch, {
      rolePromptRef: this.#coordinatorPrompt(), ...options,
      running: tasks.running, activeTasks: tasks.active,
      taskObjects: loadObjects(this.db),
      workspaceGuide: this.#workspaceGuide(dispatch.space ?? ""),
    });
  }

  async #recoverTaskDecision(decision: Json): Promise<Json> {
    const taskRef = decision.run?.task_ref;
    if (typeof taskRef !== "string" || !taskRef) throw new Error("recovery requires Decision.run.task_ref");
    const folder = await this.#taskFolder(decision);
    const persistedReceipt = this.ledger.pointingAt("receipt", decision.id).at(-1) ?? null;
    if (persistedReceipt) {
      const completed = await this.acceptReceipt(decision.id, persistedReceipt, folder);
      return completed.decision ?? decision;
    }
    const current = await this.#showTask(taskRef, folder);
    const stopped = current.state === "running"
      && ((current.status === "needs" && current.needs === "stopped") || current.status === "stopped");
    if (current.state === "todo" || stopped) await this.#taskCommand(decision, "start", undefined, folder);
    const receipt = await waitForHerdrReceipt({
      ref: taskRef, folder, space: decision.space,
      previousState: "running",
    }, decision, this.#agentOptions());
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
    const workspace = this.spaces.get(decision.space) ?? this.#options.workspaces?.[decision.space];
    if (!workspace) throw new Error(`no driver workspace configured for space ${decision.space}`);
    const playbook = decision.playbook?.name ? this.collaboration.playbook(decision.playbook.name) : null;
    const driver = this.collaboration.roles.get("driver");
    const driverPrompt = driver?.prompt ? readFileSync(driver.prompt, "utf8") : undefined;
    // One resolver for this Space: the task-store keys go to the adapter as explicit arguments,
    // the role runners go into the brief's Role catalog. A Project names the folder, not a layer.
    const target = { space: decision.space };
    const settings = this.#taskSettings();
    const roleCatalog = this.collaboration.roleCatalog();
    for (const role of roleCatalog.roles) {
      const runner = resolveRoleRunner(settings, target, role.name).value;
      if (Object.keys(runner).length) (role as Json).runner = runner;
    }
    const skillPath = join(this.configDir, "skills", "cli", "SKILL.md");
    const cliSkill = existsSync(skillPath) ? readFileSync(skillPath, "utf8") : undefined;
    // The brief is Collie's own words for this dispatch: rendered here, handed to the Task adapter
    // as the Task's prompt, and kept nowhere — the Task's own row holds it from then on.
    const brief = briefText(dispatch, decision, folder, playbook ?? undefined, driverPrompt, roleCatalog, cliSkill);
    // Rendering changes only the payload sent to the Task adapter; the persisted Decision stays immutable.
    const effective = {
      ...decision,
      actions: decision.actions.map((action: Json) => action.kind === "spawn_task"
        ? { ...action, spawn: { ...action.spawn, brief_text: brief } }
        : action),
    };
    const driverProfile = resolveRoleRunner(settings, target, "driver").value;
    const rule = {
      to: {
        kind: "task", space: decision.space,
        ...(playbook ? { playbook: { name: playbook.name, version: playbook.version } } : {}),
        cwd: { path: folder, kind: "git" },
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
      ...this.#agentOptions(),
      onSpawn: async (task) => {
        // What this Task is about, in the Message object's own words: a later round about the
        // same object has to find it instead of spawning beside it. The spawn's own declaration
        // first: a human Message names no object.
        const declared = decision.actions.find((action: Json) => action.kind === "spawn_task")?.spawn?.object;
        const object = declared ?? dispatch.message?.object;
        if (object && typeof object.kind === "string" && object.kind !== "none" && typeof object.id === "string") {
          recordObject(this.db, task.ref, { kind: object.kind, id: object.id });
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
        this.#notifyNewTask(bound);
        await this.#options.agent?.onSpawn?.(task);
      },
    });
    if (!bound) throw new Error("spawn completed without a Task binding");
    this.#tasks.set(spawned.ref, { ref: spawned.ref, space: spawned.space, folder: spawned.folder, state: "running" });
    const receipt = await waitForHerdrReceipt(spawned, bound, this.#agentOptions());
    const completed = await this.acceptReceipt(bound.id, receipt, spawned.folder);
    return completed.decision ?? bound;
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
        return asked;
      }
      decision = await this.#executeSpawn(decision, dispatch, located.folder);
    } else if (decision.run?.task_ref && decision.actions.length === 0) {
      const persistedReceipt = this.ledger.pointingAt("receipt", decision.id).at(-1) ?? null;
      if (persistedReceipt || recovery) {
        decision = await this.#recoverTaskDecision(decision);
        return { ...result, decision };
      }
      const folder = await this.#taskFolder(decision);
      await this.#taskCommand(decision, "start");
      const receipt = await waitForHerdrReceipt({
        ref: decision.run.task_ref, folder, space: decision.space,
        previousState: "ready",
      }, decision, this.#agentOptions());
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
      const raised = this.ledger.ofType("message", "human.ticket_requested").find((item) => item.key === `human:ticket:${key}`);
      if (raised) {
        const caseOf = this.ledger.pointingAt("case", raised.id).at(-1) ?? null;
        const decision = caseOf ? this.ledger.pointingAt("decision", caseOf.id).at(-1) ?? null : null;
        return { decision_id: decision?.id ?? null, ticket_ref: decision?.run?.task_ref ?? null, deduped: true };
      }
    }

    const at = (this.#options.now ?? (() => new Date()))().toISOString();
    const id = ledgerId("msg");
    const message = humanMessage({
      id, space, key: key ? `human:ticket:${key}` : `human:ticket:${id}`, type: "human.ticket_requested", title,
      dataRef: factRef("message", id), dataDigest: `sha256:${createHash("sha256").update(brief).digest("hex")}`, at,
      content: brief,
      ...(input.repodir ? { repodir: folder } : {}),
    });
    this.ledger.append("message", message);
    const dispatch: Dispatch = { kind: "coordinator", laneKey: message.merge.lane_key, space, message };
    // What the Decision carries is a path the protocol accepts; the brief the service renders
    // replaces it before the Task is started.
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
      ? this.ledger.factOf("decision", proposal.supersedes_ref)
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
      const stored = JSON.parse(String(message.content ?? "{}"));
      if (!isDeepStrictEqual(stored.result, output) || (message.repodir ?? null) !== (repodir ?? null)) {
        throw new Error("turn_id reused with a different CoordinatorResult");
      }
      const completed = this.#readOutcome("commit", turnId);
      if (completed) return completed as CoordinatorResult;
    } else {
      const at = this.#at();
      const id = ledgerId("msg");
      const body = JSON.stringify({ origin: "human", result: output });
      message = humanMessage({
        id, space, key: turnKey, type: "human.turn",
        title: String(proposal?.why ?? output.request?.prompt ?? output.message ?? "human turn").slice(0, 80),
        dataRef: factRef("message", id), dataDigest: `sha256:${createHash("sha256").update(body).digest("hex")}`, at,
        content: body,
        ...(repodir ? { repodir } : {}),
      });
      this.ledger.append("message", message);
    }
    const dispatch: Dispatch = { kind: "coordinator", laneKey: message.merge.lane_key, space, message };
    const previousCase = this.ledger.pointingAt("case", message.id).at(-1) ?? null;
    const persistedDecision = previousCase ? this.ledger.pointingAt("decision", previousCase.id)[0] ?? null : null;
    const persistedRequest = previousCase ? this.ledger.pointingAt("request", previousCase.id)[0] ?? null : null;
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
          ...(proposal ? { decision: { ...proposal, playbook: { name: playbook!.name, version: playbook!.version } } } : {}),
        }),
        ...(this.#options.now ? { now: this.#options.now } : {}),
        ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
      });
    }
    const executed = await this.#executeResult(result, dispatch, false, Boolean(previousMessage));
    this.#writeOutcome("commit", turnId, executed);
    return executed;
  }

  /**
   * Repair entry: a task entry exists but has no Decision (the coordinator used the task
   * CLI directly). Create a Decision that links it, with no spawn action, so Inbox/Ticket can
   * project the existing Work without duplicating it.
   */
  async adoptTicket(input: { space?: string; task_ref?: string; title?: string; brief?: string; kind?: string; folder?: string; object?: { kind: string; id: string } }): Promise<Json> {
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
    if (input.object && input.object.kind !== "none" && input.object.id) recordObject(this.db, taskRef, input.object);
    const existing = this.ledger.ofTask("decision", taskRef).at(-1);
    if (existing) return { decision_id: existing.id, ticket_ref: taskRef, adopted: false };

    const brief = typeof input.brief === "string" && input.brief.trim()
      ? input.brief.slice(0, 200_000)
      : task?.prompt ?? `# ${title}\n\nAdopted existing task ${taskRef}.`;
    const at = (this.#options.now ?? (() => new Date()))().toISOString();
    const id = ledgerId("msg");
    const message = humanMessage({
      id, space, key: `human:ticket:adopt:${id}`, type: "human.ticket_requested", title,
      dataRef: factRef("message", id), dataDigest: `sha256:${createHash("sha256").update(brief).digest("hex")}`, at,
      content: brief,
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
        },
        request: null,
        message: null,
      }),
      ...(this.#options.now ? { now: this.#options.now } : {}),
      ...(this.#options.rolePromptRef ? { rolePromptRef: this.#options.rolePromptRef } : {}),
    });
    return { decision_id: decision.decision!.id, ticket_ref: taskRef, adopted: true };
  }

  /** Each ingress job gets a fresh headless Coordinator, serialized per space. */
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

  /** An external envelope becomes a Message here; one with no Space is told about before it is refused. */
  intake(input: Json): Json {
    try {
      return intakeEvent(input, this.stateDir);
    } catch (error) {
      if (String(error instanceof Error ? error.message : error).includes("requires space")) this.#notifyUnattributed(input);
      throw error;
    }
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
      return executed;
    }
    throw new Error(`unsupported dispatch kind: ${(dispatch as Json).kind}`);
  }

  /** Every lane whose cooldown has passed is judged again, under the source's own rules. */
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
    if (due.length) this.#projectIngress();
    return due.length;
  }

  #recordOnly(dispatch: Dispatch): CoordinatorResult {
    const request = this.ledger.append("request", recordOnlyRequest(dispatch, this.#at()));
    const result = { decision: null, request, message: null };
    this.#notifyResult(result);
    return result;
  }

  async #taskDecision(task: Json): Promise<Json> {
    const ref = String(task.ref);
    this.#tasks.set(ref, structuredClone(task));
    const existing = this.ledger.ofTask("decision", ref).at(-1);
    if (existing) return existing;
    const adopted = await this.adoptTicket({
      space: task.space, task_ref: ref, title: task.title ?? ref,
      brief: task.prompt ?? `Continue ${ref}`, kind: "build",
    });
    return this.ledger.factOf("decision", adopted.decision_id)!;
  }

  async #showTask(ref: string, folder?: string): Promise<Json> {
    if (this.#options.taskStore) {
      const ported = await showTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        folder,
        ref,
        run: this.#run(),
      });
      if (ported.ok) return ported.view as Json;
    }
    const run = this.#runner();
    return run(["show", ref, ...(folder ? ["--folder", folder] : []), "--json"]);
  }

  /** Every list, slim, as the Inbox reads them. */
  async #listAll(): Promise<Json> {
    return await withStoreTurn(async () => await this.#listAllOnce());
  }

  async #listAllOnce(): Promise<Json> {
    if (this.#options.taskStore) {
      const ported = await listTasks({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        all: true,
        slim: true,
        run: this.#run(),
      });
      if (ported.ok) return ported.groups as Json;
    }
    const run = this.#runner();
    return run(["list", "--all", "--json", "--slim"]);
  }

  /** What an agent's new session is told (collie-chat's SessionStart hook asks
   *  `collie _session-note <terminal>`): an Assistant's settings block and the Reactions
   *  guide, any other agent's Reactions words; "" outside Herdr. */
  async sessionNote(terminal: string): Promise<string> {
    if (!this.#options.taskStore) return "";
    return sessionNote({
      terminal, root: storeRoot(this.#options.taskStore.dir, this.db), d: readSettings(settingsPath()),
      now: this.#options.now ? this.#options.now().getTime() : Date.now(), run: this.#run(),
    });
  }

  /** An agent tells the person something that can't wait (`collie alert`): a toast and a sound in
   *  every Herdr window, as the herdr.alert label on its own terminal. */
  async alert(input: { title: string; body?: string; task?: string; folder?: string; me?: string; cwd?: string }): Promise<Json> {
    return sendAlert({
      run: this.#run(), root: storeRoot(this.#options.taskStore?.dir, this.db),
      me: input.me ?? process.env.HC_TERMINAL_ID ?? "", title: input.title,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.task !== undefined ? { task: input.task } : {}),
      ...(input.folder !== undefined ? { folder: input.folder } : {}),
      now: this.#options.now ? this.#options.now().getTime() : Date.now(),
    });
  }

  /** Codex's PermissionRequest hook (`collie _allow --command <entry>`): this launch's own
   *  commands are allowed at once; anything else goes to the chat's card, and without one's
   *  answer Codex asks the person as usual. `out` is what the hook prints. */
  async allow(input: { raw: string; command: string }): Promise<{ out: string }> {
    let data: Json = {};
    try { data = JSON.parse(input.raw || "{}"); } catch { return { out: "" }; }
    if (process.env.COLLIE_HOOK_LOG) {
      try { appendFileSync(process.env.COLLIE_HOOK_LOG, `${JSON.stringify(data)}\n`); } catch { /* not writable */ }
    }
    const home = process.env.HOME ?? "";
    const appHome = process.env.HERDR_APP_HOME ?? join(home, ".config", "herdr-app");
    if (ownCommand(askedCommand(data), Bun.which("herdr-browser"))) {
      return { out: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }) };
    }
    return { out: await askCard(input.raw, { appHome }) };
  }

  /** `restore-spaces [backup|latest]`: what a backup would recreate; a dry run, nothing changed. */
  async restoreSpaces(backup?: string): Promise<Json> {
    const home = process.env.HOME ?? "";
    const { plan, text } = restoreSpaces({ appHome: join(home, ".config", "herdr-app"), ...(backup ? { backup } : {}) });
    return { ...plan, text };
  }

  /** `collie feedback send "<one line>" --details "…"`: an agent reports a problem in Shepherdr itself;
   *  its Coordinator offers it to the person and files it only on yes. */
  async feedbackCommand(args: string[], caller: commands.Caller = {}): Promise<Json> { return commands.feedback(this.#commands(), args, caller); }

  /** `home show|report|pass`: what the home Assistant asks, and one round now. */
  async homeCommand(args: string[], caller: commands.Caller = {}): Promise<Json> { return commands.home(this.#commands(), args, caller); }

  /** `autopilot`: what an Assistant on Autopilot saves, a schedule checked without saving, and
   *  switching a Space's Autopilot on or off.
  async autopilotCommand(args: string[], caller: commands.Caller = {}): Promise<Json> { return commands.autopilot(this.#commands(), args, caller); }

  /** `auto ...`: a folder's saved task that a time or an event adds again. */
  async autoCommand(args: string[], caller: commands.Caller = {}): Promise<Json> { return commands.auto(this.#commands(), args, caller); }

  /** `machines sync [machine…] [--check] [--force]`: the same Collie on every machine herdr-core
   *  links to. */
  async machinesCommand(args: string[]): Promise<Json> { return commands.machines(this.#commands(), args); }

  /** Every live Assistant on every machine reachable from here (`collie machine reach --assistants`). */
  async assistants(input: { refresh?: boolean } = {}): Promise<Json[]> {
    const { rows } = await directory({
      root: storeRoot(this.#options.taskStore?.dir, this.db), run: this.#run(), home: process.env.HOME ?? "",
      now: this.#options.now ? this.#options.now().getTime() : Date.now(), ...(input.refresh ? { refresh: true } : {}),
    });
    return rows;
  }

  /** A message to another Assistant, here or on a machine reachable from here
   *  (`collie machine tell <target> <text>`). */
  async tellAssistant(input: { target: string; text: string; sender?: string }): Promise<Json> {
    return tell({
      target: input.target, text: input.text, root: storeRoot(this.#options.taskStore?.dir, this.db), run: this.#run(),
      home: process.env.HOME ?? "", now: this.#options.now ? this.#options.now().getTime() : Date.now(),
      ...(input.sender !== undefined ? { sender: input.sender } : {}),
    });
  }

  /** The reach map from here (`collie reach`): what this machine reaches, and through what. */
  async reach(input: { refresh?: boolean; map?: boolean } = {}): Promise<Json> {
    const map = await reach({
      root: storeRoot(this.#options.taskStore?.dir, this.db), run: this.#run(), home: process.env.HOME ?? "",
      now: this.#options.now ? this.#options.now().getTime() : Date.now(), ...(input.refresh ? { refresh: true } : {}),
      // `--map` is the map as last checked, which a mod walks; without it, the view a person reads,
      // probed when it has gone stale.
      ...(input.map ? { stored: true } : {}),
    });
    return input.map ? map : reachView(map);
  }

  /** What the retry pass remembers of each terminal it is carrying: the pass's own rows. */
  retryRows(): Json {
    return readPassState(this.db, "retries");
  }

  /** This machine's own node of the reach map, checked now (`collie _probe`): what another
   *  machine's probe asks for through a link. */
  async reachProbe(input: { depth?: number; seen?: string[]; timeout?: number } = {}): Promise<Json> {
    return probeNode({
      run: this.#run(), home: process.env.HOME ?? "", ...(input.depth !== undefined ? { depth: input.depth } : {}),
      ...(input.seen ? { seen: input.seen } : {}), ...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
    });
  }

  async taskCommand(args: string[]): Promise<Json> {
    return await withStoreTurn(async () => await this.#taskCommandOnce(args));
  }

  async #taskCommandOnce(args: string[]): Promise<Json> {
    const [command, ...rest] = args;
    // The hook's own command: the words a new session starts with, as JSON string content
    // (escaped, without the quotes) so the hook can put them in its own JSON as they are.
    if (command === "_session-note") {
      const text = await this.sessionNote(rest[0] ?? "").catch(() => "");
      return text ? JSON.stringify(` ${text}`).slice(1, -1) : "";
    }
    if (!publicTaskCommands.includes(command)) {
      throw new Error("collie task supports only " + publicTaskCommands.join("/"));
    }
    // Every adapter call is parsed as JSON, and the adapter prints text without --json:
    // ask for JSON once, whatever the command, instead of keeping a list of the ones that need it.
    const forwarded = args.includes("--json") ? args : [...args, "--json"];
    // What a ported flow cannot answer is asked of the layer a test injected, when it injected one;
    // there is no other task layer, so without one the command says so.
    const other = this.#options.agent?.run;
    const noStore = (verb: string): string => `collie task ${verb} needs this service's task store, and it has none`;
    const machine = argValue(args, "--on");
    if (machine) {
      const remoteArgs = forwarded.filter((_, index) => index !== args.indexOf("--on") && index !== args.indexOf("--on") + 1);
      const run = this.#run();
      return JSON.parse(await run("hc", ["exec", "--on", machine, "--", "collie", "task", ...remoteArgs]) || "{}");
    }
    const run = this.#runner();
    if (command === "list" && this.#options.taskStore) {
      const settings = readSettings(settingsPath());
      const ported = await listTasks({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        folder: argValue(rest, "--folder"),
        all: rest.includes("--all"),
        slim: rest.includes("--slim"),
        archived: rest.includes("--archived"),
        ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
        run: this.#run(),
        settings,
        machineHold: () => machineHold({ settings, home: process.env.HOME ?? "", storeDir: this.#options.taskStore!.dir }),
      });
      // A list this pass cannot answer — no store, or an empty one without --all — is left to
      // the command's own refusal, or to the layer a test injected.
      if (ported.ok && (rest.includes("--all") || ported.groups.length > 0)) {
        return (rest.includes("--all") ? ported.groups : ported.groups[0]) as Json;
      }
    }
    if (command === "show" && this.#options.taskStore && typeof rest[0] === "string" && rest[0]) {
      const ported = await showTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        folder: argValue(rest, "--folder"),
        ref: rest[0],
        evidence: rest.includes("--evidence"),
        ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
        run: this.#run(),
      });
      if (ported.ok) return ported.view as Json;
    }
    if (command === "edit" && this.#options.taskStore && typeof rest[0] === "string" && rest[0]) {
      const ported = await editTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        folder: argValue(rest, "--folder"),
        ref: rest[0],
        flags: editFlagsFromArgv(rest),
        ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
        run: this.#run(),
      });
      if (ported.ok) return ported.view as Json;
    }
    if (command === "start" && this.#options.taskStore && typeof rest[0] === "string" && rest[0]) {
      const ported = await startTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        folder: argValue(rest, "--folder"),
        ref: rest[0],
        flags: startFlagsFromArgv(rest),
        ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
        run: this.#run(),
        templates: process.env.COLLIE_TASK_TEMPLATES ?? join(process.env.HOME ?? "", ".config", "herdr-core", "templates"),
        machine: machineOf(readSettings(settingsPath()), process.env),
        worktreesRoot: process.env.COLLIE_WORKTREES ?? join(process.env.HOME ?? "", ".local", "share", "collie", "worktrees"),
        machineHold: () => machineHold({ settings: readSettings(settingsPath()), home: process.env.HOME ?? "", storeDir: this.#options.taskStore!.dir }),
      });
      if (!ported.ok) return other ? await other(forwarded) : { error: ported.reason };
      return {
        ...ported.view, ...(ported.reason ? { reason: ported.reason } : {}),
        ...(ported.started ? { terminal: ported.started.terminal, space: ported.started.space, parent: ported.started.parent, resumed: ported.started.resumed } : {}),
      } as Json;
    }
    if (command === "rm" && this.#options.taskStore && typeof rest[0] === "string" && rest[0]) {
      const ported = await rmTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        folder: argValue(rest, "--folder"),
        ref: rest[0],
        run: this.#run(),
      });
      if (ported.ok) return ported.view as Json;
    }
    if (command === "config" && this.#options.taskStore) {
      const prefix = argValue(rest, "--prefix");
      const ported = await configTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        folder: argValue(rest, "--folder"),
        ...(prefix === undefined ? {} : { prefix }),
        run: this.#run(),
      });
      if (ported.ok) return ported.view as Json;
    }
    if (command === "switch" && this.#options.taskStore && typeof rest[0] === "string" && rest[0]) {
      const settings = readSettings(settingsPath());
      const home = process.env.HOME ?? "";
      const ported = await switchTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings,
        folder: argValue(rest, "--folder"),
        ref: rest[0],
        run: this.#run(),
        machine: machineOf(settings, process.env),
        templates: process.env.COLLIE_TASK_TEMPLATES ?? join(home, ".config", "herdr-core", "templates"),
        worktreesRoot: process.env.COLLIE_WORKTREES ?? join(home, ".local", "share", "collie", "worktrees"),
        home,
        ...switchFlagsFromArgv(rest),
      });
      if (ported.ok) {
        return {
          ...ported.view, terminal: ported.started.terminal, space: ported.started.space,
          parent: ported.started.parent, resumed: ported.started.resumed, ended: ported.ended,
        } as Json;
      }
    }
    if (command === "status" && this.#options.taskStore && typeof rest[0] === "string") {
      const done = argValue(rest, "--done");
      const ported = await statusTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        folder: argValue(rest, "--folder"),
        ref: rest[0],
        flags: {
          text: typeof rest[1] === "string" && !rest[1].startsWith("--") ? rest[1] : "",
          ...(done === undefined ? {} : { done: Number(done) }),
          ...(argValue(rest, "--left") === undefined ? {} : { left: argValue(rest, "--left") }),
        },
        ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
        run: this.#run(),
      });
      if (ported.ok) return ported.view as Json;
    }
    if (["list", "show", "status", "edit"].includes(command)) return other ? await other(forwarded) : { error: noStore(command) };

    if (command === "add" && this.#options.taskStore && typeof rest[0] === "string") {
      const ported = await addTask({
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        folder: argValue(rest, "--folder"),
        title: rest[0],
        flags: addFlagsFromArgv(rest),
        ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
        run: this.#run(),
      });
      if (ported.ok) {
        const task = ported.view as Json;
        const decision = await this.#taskDecision(task);
        this.#notifyNewTask(decision);
        return { ...task, decision_id: decision.id };
      }
    }

    if (command === "add") {
      if (!other) return { error: noStore(command) };
      const task = await other(forwarded);
      const decision = await this.#taskDecision(task);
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
        const existing = this.ledger.ofTask("receipt", ref).find((receipt) => receipt.task.state_changed_at === changedAt);
        if (existing) return { receipt: existing, decision };
      } else if (task.state !== "running") {
        throw new Error(`${ref} is ${task.state}; only a running task can become ready`);
      } else {
        const ported = this.#options.taskStore
          ? await readyTask({
            root: storeRoot(this.#options.taskStore.dir, this.db),
            settings: readSettings(settingsPath()),
            folder,
            ref,
            flags: {
              summary: argValue(rest, "--summary"), details: argValue(rest, "--details"),
              proof: argValue(rest, "--proof"), agentsMd: argValue(rest, "--agents-md"),
            },
            artifactsDir: artifactsDir(),
            ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
            run: this.#run(),
          })
          : null;
        if (!ported?.ok) {
          if (!other) return { error: ported?.reason ?? noStore(command) };
          await other(forwarded);
        }
      }
      const receipt = await waitForHerdrReceipt({
        ref, folder: folder ?? task.folder, space: decision.space, previousState: task.state,
      }, decision, this.#agentOptions());
      const completed = await this.acceptReceipt(decision.id, receipt, folder);
      return { receipt, decision: completed.decision ?? decision, result: completed };
    }

    // Only accepting and dropping are Decisions; any other command is answered above, or refused,
    // and must never fall into the archive reply.
    if (command !== "accept" && command !== "done") {
      return other ? await other(forwarded) : { error: `collie task ${command} is not a command this service answers` };
    }

    const receipt = this.ledger.ofTask("receipt", ref).at(-1) ?? null;
    const outcome = await this.reply({
      space: decision.space, task_ref: ref,
      ...(command === "accept" ? { receipt_ref: receipt?.id } : {}),
      option: command === "accept" ? "accept" : "archive", message: "",
      turn_id: `task:${command}:${ref}:${receipt?.id ?? task.state}`,
    });
    return { ...outcome, decision_id: decision.id };
  }

  async artifactCommand(args: string[], ...rest: never[]): Promise<Json> { return commands.artifact(this.#commands(), args, ...rest); }

  async switchTask(input: { task?: string; argv?: string[] }): Promise<Json> {
    if (typeof input.task !== "string" || !input.task) throw new Error("switch requires a canonical Task ref");
    // The window asks with the command line's own flags; the service answers the command.
    return this.taskCommand(["switch", input.task, ...(Array.isArray(input.argv) ? input.argv : [])]);
  }

  async #liveTerminals(): Promise<Json[]> {
    return liveTerminals(this.#run());
  }

  // A live terminal whose Task no longer exists is a leak: a store deleted outside the service,
  // or a release that failed after the Receipt (LIFE §7 lets it only log). What owns a terminal is
  // the service's judgment; Herdr only kills what it is told to.
  async reapOrphanTerminals(live?: Json[]): Promise<string[]> {
    const terminals = live ?? await this.#liveTerminals();
    // Nothing to judge: don't pay for the adapter's lists when no Task terminal is live.
    if (!terminals.some((terminal) => typeof terminal.labels?.[LABELS.task] === "string")) return [];
    const run = this.#runner();
    const runtime = this.#run();
    const known = new Set<string>();
    // An archived Task is hidden from the default list and still owns its terminals.
    for (const args of [["list", "--all", "--slim", "--json"], ["list", "--all", "--slim", "--json", "--archived"]]) {
      const groups = await run(args);
      for (const group of Array.isArray(groups) ? groups : [groups]) {
        for (const task of group?.tasks ?? []) if (typeof task?.key === "string") known.add(task.key);
      }
    }
    const reaped: string[] = [];
    for (const terminal of terminals) {
      const address = String(terminal.address ?? "");
      // Another machine's service owns its terminals.
      if (!address || address.includes("/")) continue;
      const key = terminal.labels?.[LABELS.task];
      if (typeof key !== "string" || known.has(key)) continue;
      await runtime("hc", ["kill", address]);
      reaped.push(address);
    }
    return reaped;
  }

  /** The queue pass's own report, when the service ran it. */
  async #queueReport(): Promise<{ owned: boolean; report: Json }> {
    if (!this.#options.taskStore) return { owned: false, report: {} };
    const settings = readSettings(settingsPath());
    const home = process.env.HOME ?? "";
    const ported = await tickRunnable({
      root: storeRoot(this.#options.taskStore.dir, this.db),
      settings,
      now: Date.now(),
      run: this.#run(),
      home,
      machine: machineOf(settings, process.env),
      templates: process.env.COLLIE_TASK_TEMPLATES ?? join(home, ".config", "herdr-core", "templates"),
      worktreesRoot: process.env.COLLIE_WORKTREES ?? join(home, ".local", "share", "collie", "worktrees"),
      machineHold: () => machineHold({ settings, home, storeDir: this.#options.taskStore!.dir }),
    }).catch(() => ({ ok: false as const, reason: "declined" }));
    // The queue is this service's own whenever its pass answers, whatever it had to start: an
    // empty report is an answer, not a reason to run the pass again.
    return { owned: ported.ok, report: ported.ok ? ported.report : {} };
  }

  /** What a task's agents are doing, every few seconds. */
  async watchTasks(): Promise<Json> {
    return await withStoreTurn(async () => {

    if (!this.#options.taskStore) return { ended: [], recovered: [], noted: [] };
    const settings = readSettings(settingsPath());
    return await watchAgents({
      root: storeRoot(this.#options.taskStore.dir, this.db),
      settings,
      run: this.#run(),
      now: Date.now(),
      home: process.env.HOME ?? "",
      machine: machineOf(settings, process.env),
      templates: process.env.COLLIE_TASK_TEMPLATES ?? join(process.env.HOME ?? "", ".config", "herdr-core", "templates"),
      worktreesRoot: process.env.COLLIE_WORKTREES ?? join(process.env.HOME ?? "", ".local", "share", "collie", "worktrees"),
      state: this.#watch,
    });    });
  }

  async tickTasks(): Promise<Json> {
    const result = await withStoreTurn(async () => await this.#tickOnce());
    // Judging a lane and spawning what it decides is not a store pass: it waits on a model and then
    // on an agent's delivery, and no turn over the stores is held while it does. One flush at a
    // time — a tick that finds one running reports the passes it just did and leaves the lanes to it.
    if (this.#lanesFlushing) return { ...result, rejudged: 0 };
    this.#lanesFlushing = true;
    try {
      return { ...result, rejudged: await this.#flushDueLanes() };
    } catch (error) {
      console.error(`collie lane flush failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ...result, rejudged: 0 };
    } finally {
      this.#lanesFlushing = false;
    }
  }

  async #tickOnce(): Promise<Json> {
    // What the Settings page says about a connection and a repository is the checks: the tick keeps
    // them current (one round per five minutes) and rewrites the snapshot the page reads when one
    // ran. In the background: a provider that answers slowly must not hold the tick.
    void this.refreshChecks().then((ran) => { if (ran) void this.refreshSettingsSnapshot(); });
    // The queue is the service's own: a due task joins it and a queued one starts while there is
    // room, and the machine's own answer says whether it has room.
    const { owned: ownsQueue, report: queueReport } = await this.#queueReport();
    // Every pass over finished work is the service's own too.
    const report: Json = { ...queueReport };
    if (this.#options.taskStore) {
      const pass = {
        root: storeRoot(this.#options.taskStore.dir, this.db),
        settings: readSettings(settingsPath()),
        now: Date.now(),
        run: this.#run(),
        home: process.env.HOME ?? "",
        report,
      };
      await revivePass({
        root: pass.root, now: pass.now, run: pass.run, home: pass.home, report,
        machine: machineOf(pass.settings, process.env),
      }).catch((error) => console.error(`collie revive failed: ${error instanceof Error ? error.message : error}`));
      await retryPass({
        ...pass, machine: machineOf(pass.settings, process.env),
        templates: process.env.COLLIE_TASK_TEMPLATES ?? join(process.env.HOME ?? "", ".config", "herdr-core", "templates"),
        worktreesRoot: process.env.COLLIE_WORKTREES ?? join(process.env.HOME ?? "", ".local", "share", "collie", "worktrees"),
      }).catch((error) => console.error(`collie retry failed: ${error instanceof Error ? error.message : error}`));
      await newsPass({ root: pass.root, now: pass.now, run: pass.run, home: pass.home, report, settings: pass.settings })
        .catch((error) => console.error(`collie news failed: ${error instanceof Error ? error.message : error}`));
      await autopilotPass({
        root: pass.root, cfg: pass.settings, now: pass.now, run: pass.run, home: pass.home, report,
      }).catch((error) => console.error(`collie autopilot failed: ${error instanceof Error ? error.message : error}`));
      // The reach map, refreshed in the background: the round never waits on another machine.
      machinesPass({ root: pass.root, now: pass.now, run: pass.run, home: pass.home, report });
      await homePass({
        root: pass.root, cfg: pass.settings, now: pass.now, run: pass.run, home: pass.home, report,
        appHome: join(pass.home, ".config", "herdr-app"),
        worktrees: process.env.COLLIE_WORKTREES ?? join(pass.home, ".local", "share", "collie", "worktrees"),
      }).catch((error) => console.error(`collie home failed: ${error instanceof Error ? error.message : error}`));
      await automationsRound({
        root: pass.root, settings: pass.settings, now: pass.now, run: pass.run, home: pass.home, report,
        machine: machineOf(pass.settings, process.env),
        templates: process.env.COLLIE_TASK_TEMPLATES ?? join(process.env.HOME ?? "", ".config", "herdr-core", "templates"),
        worktreesRoot: process.env.COLLIE_WORKTREES ?? join(process.env.HOME ?? "", ".local", "share", "collie", "worktrees"),
      }).catch((error) => console.error(`collie automations failed: ${error instanceof Error ? error.message : error}`));
      await backupPass({
        appHome: join(process.env.HOME ?? "", ".config", "herdr-app"), now: pass.now, run: pass.run, report,
        sh: defaultSh, notReal: notReal(), db: this.db,
      }).catch((error) => console.error(`collie backup failed: ${error instanceof Error ? error.message : error}`));
      for (const pass_ of [endDonePass, lostLogsPass, archivePass]) {
        await pass_.call(null, pass).catch((error) => console.error(`collie ${pass_.name} failed: ${error instanceof Error ? error.message : error}`));
      }
      await stopSchedulerPass({ run: pass.run, report })
        .catch((error) => console.error(`collie scheduler stop failed: ${error instanceof Error ? error.message : error}`));
      await memoryGuard({ ...pass, storeDir: pass.root.dir })
        .catch((error) => console.error(`collie memory guard failed: ${error instanceof Error ? error.message : error}`));
      await browserPass({
        home: pass.home, settings: pass.settings, now: pass.now, run: pass.run, report,
        taskRoot: storeRoot(this.#options.taskStore.dir, this.db),
      }).catch((error) => console.error(`collie browser pass failed: ${error instanceof Error ? error.message : error}`));
    }
    // Nothing else in a pass: every step above is the service's own.
    const result: Json = {};
    const live = await this.#liveTerminals().catch(() => []);
    // A machine to tick is one whose Coordinator or resumable agent is live here.
    const machines = new Set<string>();
    for (const terminal of live) {
      const labels = terminal.labels ?? {};
      const address = String(terminal.address ?? "");
      if (address.includes("/") && (labels[LABELS.role] === "coordinator" || labels[LABELS.resume])) {
        machines.add(address.split("/")[0]);
      }
    }
    // Another machine's own service ticks itself: asked through herdr, never through this service's
    // task layer. One machine that cannot answer does not stop the pass.
    for (const machine of machines) {
      await this.#run()("hc", ["exec", "--on", machine, "--", "collie", "service", "tick"]).catch((error) => {
        console.error(`collie remote tick failed on ${machine}: ${error instanceof Error ? error.message : error}`);
      });
    }
    // Reaping must never keep receipts from being reconciled.
    const reaped = await this.reapOrphanTerminals(live).catch((error) => {
      console.error(`collie orphan reap failed: ${error instanceof Error ? error.message : error}`);
      return [] as string[];
    });
    await this.reconcileReadyReceipts().catch((error) => {
      console.error(`collie receipt reconcile failed: ${error instanceof Error ? error.message : error}`);
    });
    return { ...result, ...report, reaped };
  }

  async reconcileReadyReceipts(): Promise<Json[]> {
    const recovered: Json[] = [];
    for (const space of Object.keys(this.#options.workspaces ?? {})) {
      const { active } = await herdrTaskSnapshot(space, {
        run: this.#snapshotRunner(),
        ...(this.#options.now ? { now: this.#options.now } : {}),
      });
      for (const task of active.filter((item) => item.state === "ready")) {
        const changedAt = isoMs(task.ready_at);
        const existing = this.ledger.ofTask("receipt", task.ref).find((receipt) => receipt.task.state_changed_at === changedAt);
        if (existing) continue;
        const decision = await this.#taskDecision(task);
        const receipt = await waitForHerdrReceipt({
          ref: task.ref, folder: task.folder, space: decision.space, previousState: "running",
        }, decision, this.#agentOptions());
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
      const view = await this.#runner()(["show", taskRef as string, "--json"]);
      if (typeof view.folder !== "string" || !view.folder) throw error;
      return view.folder;
    }
    if (!hasRef) return direct;
    // The Space's folder is only a guess: confirm which of this Space's folders owns the ref, so
    // start, release and recovery all reach the Task where it really lives.
    return await this.#folderOwning(taskRef as string, [direct, ...this.#spaceFolders(decision.space)]) ?? direct;
  }

  #repoDir(space: string, repodir?: string): string {
    const folder = this.spaces.get(space)?.folder ?? this.#options.workspaces?.[space]?.folder;
    if (!folder) throw new Error(`no driver workspace configured for space ${space}`);
    if (repodir === undefined) return folder;
    assertRepodir(repodir);
    const target = resolve(repodir.replace(/^~\//, `${homedir()}/`));
    if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(`no repository directory at ${target}`);
    return target;
  }

  #spaceFolders(space: string): string[] {
    const folder = this.spaces.get(space)?.folder ?? this.#options.workspaces?.[space]?.folder;
    if (!folder) return [];
    // A Task may live in a folder a Decision named. What Collie already knows about its own Tasks
    // is evidence; nobody's directory layout is a guess Collie may make.
    const found: string[] = [folder];
    for (const task of this.#tasks.values()) {
      if (task?.space === space && typeof task.folder === "string" && task.folder) found.push(task.folder);
    }
    return [...new Set(found)];
  }

  async #folderOwning(taskRef: string, candidates: string[]): Promise<string | null> {
    const run = this.#runner();
    for (const folder of [...new Set(candidates)]) {
      const view = await run(["show", taskRef, "--folder", folder, "--json"]).catch(() => null);
      if (view && typeof view === "object" && typeof view.folder === "string" && view.folder) return view.folder;
    }
    return null;
  }

  async #gitOrigin(folder: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("git", ["-C", folder, "remote", "get-url", "origin"], { timeout: 10_000 });
      const value = String(stdout).trim();
      return value || null;
    } catch {
      return null;
    }
  }

  /**
   * Which directory a spawn runs in — or the question to ask instead. A Decision that names a
   * repodir has to point at a git repository whose origin is the repository the message is about;
   * a message that names a repository nobody gave a directory for is asked about, never guessed
   * into the Space folder.
   */
  async #locateRepoDir(decision: Json, dispatch: Dispatch): Promise<{ ok: true; folder: string } | { ok: false; prompt: string }> {
    const workspace = this.spaces.get(decision.space) ?? this.#options.workspaces?.[decision.space];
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

  async #taskCommand(decision: Json, command: "accept" | "done" | "start", doneBy?: "coordinator" | "human", folderOverride?: string): Promise<Json> {
    const taskRef = decision.run?.task_ref;
    if (typeof taskRef !== "string" || !taskRef) throw new Error("task finalization requires Decision.run.task_ref");
    const folder = folderOverride ?? await this.#taskFolder(decision);
    const args = [command, taskRef, "--folder", folder,
      ...(command === "start" ? ["--space", decision.space] : []), "--json"];
    if (doneBy) args.push("--done-by", doneBy);
    const run = this.#runner();
    try {
      if (command !== "start" && this.#options.taskStore) {
        const ported = await completeTask({
          root: storeRoot(this.#options.taskStore.dir, this.db),
          folder,
          ref: taskRef,
          kind: command,
          doneBy: doneBy ?? "human",
          ...(this.#options.now ? { now: this.#options.now().getTime() } : {}),
          run: this.#run(),
        });
        if (ported.ok) return ported.view as Json;
      }
      return await run(args);
    } catch (error) {
      if (command === "start") throw error;
      // Accept/archive/drop remain valid only when show explicitly proves the Task is gone.
      try {
        const task = await this.#showTask(taskRef, folder);
        if (task?.state === "done") return task;
        if (typeof task?.error === "string" && task.error.includes(`No task ${taskRef}`)) {
          return { ref: taskRef, state: "done", missing: true };
        }
      } catch (showError) {
        const message = String(showError instanceof Error ? showError.message : showError);
        if (message.includes(`No task ${taskRef}`)) return { ref: taskRef, state: "done", missing: true };
      }
      throw error;
    }
  }

  async reply(input: {
    space?: string; request_id?: string; task_ref?: string; receipt_ref?: string;
    option?: string; message?: string | null; turn_id: string; snooze_until?: string;
    /** Record the fact only: the Coordinator that already has the words judges and commits. */
    record_only?: boolean;
  }): Promise<Json> {
    // The contract is shared with whoever builds the payload (service/reply-input.ts): an absent
    // message is "", as `collie question answer` fills an absent --message. `message` below is the human
    // Message envelope, so the Reply's own words are `words`.
    const { message: words } = replyInput(input);
    const previous = this.ledger.ofType("message", "human.reply").find((message) => message.reply?.turn_id === input.turn_id);
    const request = input.request_id ? this.ledger.factOf("request", input.request_id) : null;
    if (input.request_id && !request) throw new Error(`unknown request: ${input.request_id}`);
    const receipt = input.receipt_ref ? this.ledger.factOf("receipt", input.receipt_ref) : null;
    if (input.receipt_ref && !receipt) throw new Error(`unknown receipt: ${input.receipt_ref}`);
    const taskRef = input.task_ref ?? request?.task_ref ?? receipt?.task?.id ?? null;
    if (taskRef !== null && (typeof taskRef !== "string" || !taskRef || taskRef.length > 240)) throw new Error("invalid task_ref");
    if (request?.task_ref && taskRef !== request.task_ref) throw new Error("reply task_ref does not match Request");
    if (receipt?.task?.id && taskRef !== receipt.task.id) throw new Error("reply task_ref does not match Receipt");
    if (input.receipt_ref && request?.receipt_ref && input.receipt_ref !== request.receipt_ref) throw new Error("reply receipt_ref does not match Request");
    const linked = taskRef ? this.ledger.ofTask("decision", taskRef).at(-1) ?? null : null;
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
      const dataRef = factRef("message", id);
      const body = JSON.stringify(reply);
      message = humanMessage({
        id, space, key: `human:reply:${input.turn_id}`, type: "human.reply",
        title: (words || input.option || "Reply").slice(0, 80),
        dataRef, dataDigest: `sha256:${createHash("sha256").update(body).digest("hex")}`, at,
        content: body,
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
      message = this.ledger.append("message", message);
    }
    const saved = message;
    const savedIdentity = saved.id ?? saved.ref;
    const priorReplies = this.ledger.ofType("message", "human.reply").filter((item) => (item.id ?? item.ref) !== savedIdentity);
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
        const sourceCase = this.ledger.factOf("case", request.case_ref);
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
      const requestCase = request ? this.ledger.factOf("case", request.case_ref) : null;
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
    const decision = this.ledger.factOf("decision", decisionId);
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
    return saved;
  }

  /** The anchors the Decision that spawned a Task asked its delivery to carry. */
  #proofRequiredFor(taskRef: string): string[] {
    const spawn = this.ledger.ofTask("decision", taskRef)
      .map((decision) => (decision.supersedes_ref ? this.ledger.factOf("decision", decision.supersedes_ref) : null))
      .flatMap((decision) => decision?.actions ?? [])
      .find((action: Json) => action.kind === "spawn_task")?.spawn;
    return (Array.isArray(spawn?.proof_required) ? spawn.proof_required : []).map(String);
  }

  async acceptReceipt(decisionId: string, receipt: Json, folder?: string): Promise<CoordinatorResult> {
    const decision = this.ledger.factOf("decision", decisionId);
    if (!decision) throw new Error(`unknown decision: ${decisionId}`);
    if (receipt.decision_ref !== decisionId) throw new Error(`receipt ${receipt.id} belongs to another Decision`);
    if (receipt.task?.id !== decision.run?.task_ref) throw new Error(`receipt ${receipt.id} belongs to another Task`);
    const sameState = receipt.task?.id
      ? this.ledger.ofTask("receipt", receipt.task.id).find((item) => item.task?.state_changed_at === receipt.task.state_changed_at)
      : undefined;
    const existing = this.ledger.factOf("receipt", receipt.id);
    const original = existing ?? sameState;
    let message = this.ledger.ofType("message", "task.ready").find((item) => item.key === original?.id);
    if (sameState && !existing) {
      if (!message) return { decision, request: null, message: null };
      receipt = { ...receipt, id: original!.id };
    }
    if (sameState && message) {
      const previousCase = this.ledger.pointingAt("case", message.id)[0] ?? null;
      const completed = previousCase && (this.ledger.pointingAt("decision", previousCase.id).length > 0
        || this.ledger.pointingAt("request", previousCase.id).length > 0);
      if (completed) return { decision, request: null, message: null };
    }
    if (existing && !message) {
      return { decision, request: null, message: null };
    }

    if (!sameState) {
      // The Receipt is a fact of its own: the Message points at it instead of copying it out.
      const body = JSON.stringify(receipt);
      const receiptPath = factRef("receipt", receipt.id);
      message = {
        // Where it came from, and the namespace a Decision's key is derived from: Collie's own task layer.
        id: ledgerId("msg"), source: "collie", key: receipt.id, type: "task.ready",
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
          await this.#runner()(["release", receipt.task.id, "--folder", releaseFolder, "--json"]);
        } catch (error) {
          console.error(`collie agent release failed: ${error instanceof Error ? error.message : error}`);
        }
      }
    }
    this.#tasks.set(receipt.task.id, { ...this.#tasks.get(receipt.task.id), ...receipt.task, ref: receipt.task.id, folder: folder ?? this.#tasks.get(receipt.task.id)?.folder });
    const priorReceipts = receipt.task?.id ? this.ledger.ofTask("receipt", receipt.task.id).filter((item) => item.id !== receipt.id) : [];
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
      return asked;
    }
    const previousCase = this.ledger.pointingAt("case", message!.id).at(-1) ?? null;
    const persistedDecision = previousCase ? this.ledger.pointingAt("decision", previousCase.id)[0] ?? null : null;
    const persistedRequest = previousCase ? this.ledger.pointingAt("request", previousCase.id)[0] ?? null : null;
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
      decisions.push(...await this.process(JSON.parse(readFileSync(path, "utf8"))));
      // Taken in: the Ledger holds the Event and `intake/` its body, so the file itself is done.
      rmSync(path, { force: true });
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
    ...(existsSync(workspacesPath) ? { workspaces: JSON.parse(readFileSync(workspacesPath, "utf8")) } : {}),
    coordinator: { settingsPath: coordinatorPath },
    taskStore: { dir: process.env.COLLIE_TASK_STORE },
  });
  // One HTTP API for everything: the CLI's command routes and the ingress route. The service
  // writes where it listens, so the CLI and the Settings page can find it — once it listens: an
  // address this process does not own would send every command to whatever does.
  const apiPort = Number(process.env.COLLIE_API_PORT ?? 8787);
  const apiHost = process.env.COLLIE_API_HOST ?? "127.0.0.1";
  const api = startApiServer(service, apiPort, apiHost);
  api.once("error", (error: Error) => {
    console.error(`collie API could not listen on ${apiHost}:${apiPort}: ${error.message}`);
    process.exit(1);
  });
  await new Promise<void>((listening) => api.once("listening", () => listening()));
  const { port: boundPort } = api.address() as { port: number };
  service.listener = { host: apiHost, port: boundPort };
  // `code_mtime` is the code this process loaded: a service started before an install is stale.
  let codeMtime = 0;
  try { codeMtime = statSync(process.argv[1]).mtimeMs; } catch { /* an unknown entry path */ }
  writeFileSync(join(stateDir, "api.json"), `${JSON.stringify({ host: apiHost, port: boundPort, state_dir: stateDir, at: Date.now(), code_mtime: codeMtime })}\n`, { mode: 0o600 });
  if (!["127.0.0.1", "::1", "localhost"].includes(apiHost)) {
    console.error(`collie API is on ${apiHost}: its command routes are reachable from the network; keep it on loopback or put an authenticating gateway in front`);
  }
  console.error(`collie API listening on http://${apiHost}:${boundPort}`);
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
  await service.tickTasks().catch((error) => console.error(`collie first tick failed: ${error instanceof Error ? error.message : error}`));
  setInterval(() => { service.tickTasks().catch((error) => console.error(`collie task tick failed: ${error}`)); }, 15_000);
  setInterval(() => { service.watchTasks().catch((error) => console.error(`collie agent watch failed: ${error}`)); }, 3_000);
  setInterval(drain, 1000);
  console.error(`collie service ready: ${incoming}`);
}
