import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { CollieService } from "./main.ts";
import { appAuth, loadIngressConfig } from "./ingress-config.ts";
import { pollWindowError, type PollWindow } from "./poll.ts";

const MAX_BODY = 1_048_576;
/** How long one /task command may run before the watchdog fails it and marks /health degraded. */
const DEFAULT_TASK_TIMEOUT_MS = 10_000;
export type ApiOptions = { taskTimeoutMs?: number; host?: string; adminKey?: string };
/** What `collie service restore` may carry: a dump of the whole database. */
type Json = Record<string, any>;
/** What a route answers: the parsed body of a POST, or the query of a GET. */
type Answer = (input: Json, query: URLSearchParams) => unknown;
/** The task lane's health, owned by the API that enforces its watchdog. */
type TaskHealth = { ok: boolean; in_flight: number; error?: string; verb?: string; at?: number };
/** The lane plus the sequence numbers that let a command started after a timeout clear it. */
type TaskLane = { health: TaskHealth; seq: number; failureSeq: number };

function taskTimeoutMsOf(options: ApiOptions): number {
  if (options.taskTimeoutMs !== undefined) return options.taskTimeoutMs;
  const configured = Number(process.env.COLLIE_TASK_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TASK_TIMEOUT_MS;
}

function send(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return response.end();
  const body = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

function readBody(request: IncomingMessage, max = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > max) request.destroy(new Error("request body too large"));
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

/** Where the command was typed, as the CLI sent it: its directory, terminal and Space. */
function callerOf(input: Json): { cwd?: string; me?: string; space?: string } {
  return {
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
    ...(typeof input.me === "string" ? { me: input.me } : {}),
    ...(typeof input.space === "string" ? { space: input.space } : {}),
  };
}

function health(service: CollieService, startedAt: number, task: TaskHealth): Json {
  return {
    ok: task.ok !== false, service: "collie", pid: process.pid,
    uptime_ms: Date.now() - startedAt, state_dir: service.stateDir,
    decisions: service.ledger.count("decision"),
    task,
  };
}

/** The command routes, one table: a path that is not in it is not a route, whatever the method. */
function commandRoutes(service: CollieService, startedAt: number, taskHealth: TaskHealth): { get: Map<string, Answer>; post: Map<string, Answer> } {
  return {
    get: new Map<string, Answer>([
      ["/health", () => health(service, startedAt, taskHealth)],
      ["/v1/collaboration", () => service.collaboration.snapshot()],
      ["/spaces", () => ({ spaces: service.spaceList() })],
      ["/apps", () => service.appList()],
      ["/sources", () => service.sourceList()],
      ["/ingress", () => service.ingressView()],
      ["/inbox/show", (_input, query) => service.inboxShow({ decision: query.get("decision") ?? undefined, item: query.get("item") ?? undefined })],
      ["/message/read", (_input, query) => service.messageRead(query.get("ref") ?? "")],
      ["/inbox", () => service.inboxSnapshot()],
      ["/receipts", (_input, query) => ({ receipts: service.receiptList(query.get("task") ?? undefined) })],
      ["/status", () => service.status()],
      ["/state/dump", () => service.stateDump()],
      ["/backup", () => service.backupNow()],
      ["/retries", () => service.retryRows()],
      ["/notifications", () => service.takeNotifications()],
      ["/settings/snapshot", () => service.settingsSnapshot()],
      ["/settings/workspace", (_input, query) => service.workspaceSettings({ space: query.get("space") ?? undefined, machine: query.get("machine") ?? undefined })],
      ["/settings/machines", (_input, query) => service.machineSettings({ machine: query.get("machine") ?? undefined })],
    ]),
    post: new Map<string, Answer>([
      ["/source/poll", (input) => service.pollSources(
        typeof input.name === "string" ? input.name : undefined,
        replayWindowOf(input),
      )],
      ["/app", (input) => service.createApp({ name: input.name, space: input.space })],
      ["/app/rotate", (input) => service.rotateApp(input.name)],
      ["/app/remove", (input) => service.removeApp(input.name)],
      ["/v1/secret", (input) => service.writeSecret(input)],
      ["/auto", (input) => service.autoCommand(input.argv, callerOf(input))],
      ["/machines", (input) => service.machinesCommand(input.argv)],
      ["/autopilot", (input) => service.autopilotCommand(input.argv, callerOf(input))],
      ["/home", (input) => service.homeCommand(input.argv, callerOf(input))],
      ["/feedback", (input) => service.feedbackCommand(input.argv, callerOf(input))],
      ["/restore-spaces", (input) => service.restoreSpaces(input.backup)],
      ["/allow", (input) => service.allow(input)],
      ["/alert", (input) => service.alert(input)],
      ["/assistants", (input) => service.assistants(input)],
      ["/tell-assistant", (input) => service.tellAssistant(input)],
      ["/reach", (input) => service.reach(input)],
      ["/reach/probe", (input) => service.reachProbe(input)],
      ["/assistant/restart", (input) => service.restartAssistant(input)],
      ["/chat/turn", (input) => service.chatTurn({ space: input.space, repodir: input.repodir, message: input.message, title: input.title, turn_id: input.turn_id })],
      ["/assistant/retry", (input) => service.retryMessage(input.message)],
      ["/reply", (input) => service.reply(input)],
      ["/inbox", (input) => service.inboxCreate({ space: input.space, repodir: input.repodir, title: input.title, brief: input.brief, kind: input.kind, playbook: input.playbook, key: input.key })],
      ["/inbox/adopt", (input) => service.inboxAdopt({ space: input.space, task_ref: input.task_ref, title: input.title, brief: input.brief, kind: input.kind, folder: input.folder, object: input.object })],
      ["/deliver", (input) => service.deliver(input.decisionId)],
      ["/task", (input) => service.taskCommand(input.argv)],
      ["/task/tick", () => service.tickTasks()],
      ["/task/switch", (input) => service.switchTask(input)],
      ["/artifact", (input) => service.artifactCommand(input.argv, input.cwd, input.env)],
      ["/log/write", (input) => service.writeLog(input)],
      ["/v1/collaboration/reload", () => service.reloadCollaboration()],
      ["/settings/workspace/write", (input) => service.writeWorkspaceSetting(input)],
    ]),
  };
}

/** The two routes that name one thing: the id is the rest of the path. */
function byId(service: CollieService, url: string): Answer | undefined {
  if (url.startsWith("/receipts/")) return () => service.receiptShow(decodeURIComponent(url.slice("/receipts/".length)));
  if (url.startsWith("/v1/events/")) return () => service.eventStatus(decodeURIComponent(url.slice("/v1/events/".length)));
  return undefined;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/** A host without brackets or an IPv4-mapped IPv6 prefix, so ::ffff:127.0.0.1 reads as 127.0.0.1. */
function hostOf(host: string | undefined): string {
  return String(host ?? "").trim().toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/, "$1");
}

/** Whether a bind host is this machine's loopback: only then are command routes local-only. */
export function isLoopbackHost(host: string | undefined): boolean {
  const value = hostOf(host);
  if (!value) return false;
  return value === "localhost" || value === "::1" || /^127(\.\d{1,3}){3}$/.test(value);
}

/** The admin key travels as a bearer token; compare without leaking how many bytes matched. */
function adminKeyAllowed(authorization: string | undefined, adminKey: string): boolean {
  if (!adminKey) return false;
  const match = /^bearer\s+(.+)$/i.exec(String(authorization ?? "").trim());
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const wanted = Buffer.from(adminKey);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** The replay window from a POST /source/poll body: strings only, trimmed; empty means unset. */
function replayWindowOf(input: Json): PollWindow {
  const window: PollWindow = {};
  for (const key of ["since", "until"] as const) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") throw new Error(`${key} must be an ISO timestamp`);
    const trimmed = value.trim();
    if (trimmed) window[key] = trimmed;
  }
  const error = pollWindowError(window);
  if (error) throw new Error(error);
  return window;
}

/** Whether a request's Host is the address this connection landed on. A name that merely resolves
 *  here — a page in a browser that pointed its own domain at loopback — is not this API's address,
 *  and a command route is this machine's own: nothing off this machine may drive it. */
export function hostMatches(host: string | undefined, localAddress: string | undefined, localPort: number | undefined): boolean {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(String(host ?? "").trim());
  if (!match) return false;
  const [, name, port] = match;
  if (Number(port) !== localPort) return false;
  const requested = hostOf(name);
  const local = hostOf(localAddress);
  if (requested === local) return true;
  return LOOPBACK.has(requested) && LOOPBACK.has(local);
}

function hostAllowed(request: IncomingMessage): boolean {
  return hostMatches(request.headers.host, request.socket.localAddress, request.socket.localPort);
}

/** Runs one /task command under a watchdog so a stuck handler answers and /health says why. */
async function taskRoute(
  lane: TaskLane, answer: Answer, input: Json, query: URLSearchParams, response: ServerResponse, timeoutMs: number,
): Promise<void> {
  const taskHealth = lane.health;
  const verb = Array.isArray(input.argv) && typeof input.argv[0] === "string" ? input.argv[0] : "";
  const seq = ++lane.seq;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const markDegraded = (message: string): void => {
    taskHealth.ok = false;
    taskHealth.error = message;
    taskHealth.verb = verb;
    taskHealth.at = Date.now();
    lane.failureSeq = seq;
  };
  taskHealth.in_flight += 1;
  const work = Promise.resolve().then(() => answer(input, query));
  // Track the underlying command even after the watchdog answers: it may still be running, and its
  // settle is what lets health clear. A timed-out command never clears the failure by itself.
  void work.then(
    (result) => {
      taskHealth.in_flight = Math.max(0, taskHealth.in_flight - 1);
      // A command started after the timeout may clear health even if the stuck handler never settles.
      if (result !== undefined && !timedOut && seq > lane.failureSeq) {
        taskHealth.ok = true;
        delete taskHealth.error;
        delete taskHealth.verb;
        delete taskHealth.at;
      }
    },
    (error) => {
      taskHealth.in_flight = Math.max(0, taskHealth.in_flight - 1);
      const message = error instanceof Error ? error.message : String(error);
      // A synchronous subprocess timeout surfaces as a normal command error, not a watchdog 504.
      // A command the watchdog already failed must not re-degrade health when it rejects later.
      if (!timedOut && seq > lane.failureSeq && /timed out|ETIMEDOUT/i.test(message)) markDegraded(message);
    },
  );
  try {
    const result = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const error = new Error(`collie task ${verb || "command"} timed out after ${timeoutMs}ms`);
          markDegraded(error.message);
          reject(error);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (result === undefined) return send(response, 404, { error: "not found" });
    send(response, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!timedOut && seq > lane.failureSeq && /timed out|ETIMEDOUT/i.test(message)) markDegraded(message);
    send(response, timedOut ? 504 : 400, { error: message });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One HTTP API: the CLI's command routes, plus the ingress route that needs an app key. */
export function apiHandler(service: CollieService, options: ApiOptions = {}) {
  const startedAt = Date.now();
  const taskLane: TaskLane = { health: { ok: true, in_flight: 0 }, seq: 0, failureSeq: 0 };
  const routes = commandRoutes(service, startedAt, taskLane.health);
  const taskTimeoutMs = taskTimeoutMsOf(options);
  const requireAdmin = !isLoopbackHost(options.host ?? "127.0.0.1");
  const adminKey = options.adminKey ?? "";
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = (request.url ?? "").split("?")[0];
    const query = new URL(request.url ?? "/", "http://localhost").searchParams;
    try {
      // Ingress is the one route another machine may call, and it asks for an app key.
      if (request.method === "POST" && url === "/v1/ingress") return await ingress(service, request, response);
      if (!hostAllowed(request)) return send(response, 403, { error: "host not allowed" });
      // Off loopback the command routes are reachable from the network: require the admin key.
      if (requireAdmin && !adminKeyAllowed(request.headers.authorization, adminKey)) {
        return send(response, 401, { error: "an admin key is required: Authorization: Bearer <api.json admin_key>" });
      }
      const answer = request.method === "GET" ? routes.get.get(url) ?? byId(service, url) : request.method === "POST" ? routes.post.get(url) : undefined;
      if (!answer) return send(response, 404, { error: "not found" });
      // A state dump is the whole database: it is the one body that is not a command's words.
      const input = request.method === "POST" ? JSON.parse((await readBody(request, MAX_BODY)) || "{}") : {};
      if (request.method === "POST" && url === "/task") return await taskRoute(taskLane, answer, input, query, response, taskTimeoutMs);
      const result = await answer(input, query);
      // A route that found nothing (an event nobody filed) answers the same way as no route at all.
      if (result === undefined) return send(response, 404, { error: "not found" });
      send(response, 200, result);
    } catch (error) {
      send(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * Events arrive over HTTP with an app key, and an app may only file into its own Space. There is
 * no other way in: no socket, no trusted local caller.
 */
async function ingress(service: CollieService, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const config = loadIngressConfig(service.configDir);
  const auth = appAuth(config, request.headers.authorization);
  if (!auth.ok || !auth.app) return send(response, 401, { error: "an app key is required: Authorization: Bearer <key>" });
  const app = config.apps[auth.app];
  const input = JSON.parse((await readBody(request)) || "{}");
  const named = Array.isArray(input.space_candidates) ? input.space_candidates.map(String) : input.space ? [String(input.space)] : [];
  const foreign = named.filter((space: string) => space !== app.space);
  try {
    if (!app.space) throw new Error(`app ${auth.app} has no Space to file into`);
    if (foreign.length) throw new Error(`app ${auth.app} may only file into ${app.space}, not ${foreign.join(", ")}`);
    const eventInput = named.length ? input : { ...input, space_candidates: [app.space] };
    const result = await service.handleEvent(service.intake(eventInput));
    service.recordAppActivity(auth.app, result.status);
    return send(response, 200, result);
  } catch (error) {
    service.recordAppActivity(auth.app, "refused", String(error instanceof Error ? error.message : error));
    return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** The one server: HTTP, always on. */
export function startApiServer(service: CollieService, port: number, host = "127.0.0.1", options: ApiOptions = {}) {
  return createServer(apiHandler(service, { ...options, host })).listen(port, host);
}
