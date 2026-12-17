import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CollieService } from "./main.ts";
import { appAuth, loadIngressConfig } from "./ingress-config.ts";

const MAX_BODY = 1_048_576;
/** What `collie service restore` may carry: a dump of the whole database. */
const DUMP_BODY = 512 * 1_048_576;
type Json = Record<string, any>;
/** What a route answers: the parsed body of a POST, or the query of a GET. */
type Answer = (input: Json, query: URLSearchParams) => unknown;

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

function health(service: CollieService, startedAt: number): Json {
  return {
    ok: true, service: "collie", pid: process.pid,
    uptime_ms: Date.now() - startedAt, state_dir: service.stateDir,
    decisions: service.ledger.decisions.length,
  };
}

/** The command routes, one table: a path that is not in it is not a route, whatever the method. */
function commandRoutes(service: CollieService, startedAt: number): { get: Map<string, Answer>; post: Map<string, Answer> } {
  return {
    get: new Map<string, Answer>([
      ["/health", () => health(service, startedAt)],
      ["/v1/collaboration", () => service.collaboration.snapshot()],
      ["/spaces", () => ({ spaces: service.spaceList() })],
      ["/apps", () => service.appList()],
      ["/ingress", () => service.ingressView()],
      ["/ticket/show", (_input, query) => service.ticketShow({ decision: query.get("decision") ?? undefined, ticket: query.get("ticket") ?? undefined })],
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
      ["/source/poll", (input) => service.pollSources(typeof input.name === "string" ? input.name : undefined)],
      ["/app", (input) => service.createApp({ name: input.name, space: input.space })],
      ["/app/rotate", (input) => service.rotateApp(input.name)],
      ["/app/remove", (input) => service.removeApp(input.name)],
      ["/v1/secret", (input) => service.writeSecret(input)],
      ["/auto", (input) => service.autoCommand(input.argv, callerOf(input))],
      ["/machines", (input) => service.machinesCommand(input.argv)],
      ["/autopilot", (input) => service.autopilotCommand(input.argv, callerOf(input))],
      ["/state/migrate", () => service.stateMigrate()],
      ["/state/import", (input) => service.stateImport(input)],
      ["/home", (input) => service.homeCommand(input.argv, callerOf(input))],
      ["/feedback", (input) => service.feedbackCommand(input.argv, callerOf(input))],
      ["/restore-spaces", (input) => service.restoreSpaces(input.backup)],
      ["/allow", (input) => service.allow(input)],
      ["/alert", (input) => service.alert(input)],
      ["/assistants", (input) => service.assistants(input)],
      ["/tell-assistant", (input) => service.tellAssistant(input)],
      ["/reach", (input) => service.reach(input)],
      ["/reach/probe", (input) => service.reachProbe(input)],
      ["/coordinator/restart", (input) => service.restartCoordinator(input)],
      ["/coordinator/result", (input) => service.commitCoordinatorResult({ space: input.space, repodir: input.repodir, result: input.result, turn_id: input.turn_id })],
      ["/coordinator/retry", (input) => service.retryMessage(input.message)],
      ["/reply", (input) => service.reply(input)],
      ["/ticket", (input) => service.createTicket({ space: input.space, repodir: input.repodir, title: input.title, brief: input.brief, kind: input.kind, playbook: input.playbook, key: input.key })],
      ["/ticket/adopt", (input) => service.adoptTicket({ space: input.space, task_ref: input.task_ref, title: input.title, brief: input.brief, kind: input.kind, folder: input.folder, object: input.object })],
      ["/deliver", (input) => service.deliver(input.decisionId)],
      ["/task", (input) => service.taskCommand(input.argv)],
      ["/task/tick", () => service.tickTasks()],
      ["/task/switch", (input) => service.switchTask(input)],
      ["/artifact", (input) => service.artifactCommand(input.argv, input.cwd, input.env)],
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

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/** Whether a request's Host is the address this connection landed on. A name that merely resolves
 *  here — a page in a browser that pointed its own domain at loopback — is not this API's address,
 *  and a command route is this machine's own: nothing off this machine may drive it. */
function hostAllowed(request: IncomingMessage): boolean {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec((request.headers.host ?? "").trim());
  if (!match) return false;
  const [, name, port] = match;
  if (Number(port) !== request.socket.localPort) return false;
  const local = request.socket.localAddress ?? "";
  if (name === local || name === `[${local}]`) return true;
  return LOOPBACK.has(name) && LOOPBACK.has(local);
}

/** One HTTP API: the CLI's command routes, plus the ingress route that needs an app key. */
export function apiHandler(service: CollieService) {
  const startedAt = Date.now();
  const routes = commandRoutes(service, startedAt);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = (request.url ?? "").split("?")[0];
    const query = new URL(request.url ?? "/", "http://localhost").searchParams;
    try {
      // Ingress is the one route another machine may call, and it asks for an app key.
      if (request.method === "POST" && url === "/v1/ingress") return await ingress(service, request, response);
      if (!hostAllowed(request)) return send(response, 403, { error: "host not allowed" });
      const answer = request.method === "GET" ? routes.get.get(url) ?? byId(service, url) : request.method === "POST" ? routes.post.get(url) : undefined;
      if (!answer) return send(response, 404, { error: "not found" });
      // A state dump is the whole database: it is the one body that is not a command's words.
      const input = request.method === "POST" ? JSON.parse((await readBody(request, url === "/state/import" ? DUMP_BODY : MAX_BODY)) || "{}") : {};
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
export function startApiServer(service: CollieService, port: number, host = "127.0.0.1") {
  return createServer(apiHandler(service)).listen(port, host);
}
