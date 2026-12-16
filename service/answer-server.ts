import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CollieService } from "./main.ts";
import { appAuth, loadIngressConfig } from "./ingress-config.ts";

const MAX_BODY = 1_048_576;
const localRoutes = ["/coordinator/result", "/coordinator/retry", "/reply", "/ticket", "/ticket/adopt", "/deliver", "/task", "/task/tick", "/task/switch", "/artifact", "/v1/collaboration/reload", "/settings/workspace", "/settings/workspace/write", "/source/poll", "/app", "/app/rotate", "/app/remove", "/v1/secret", "/auto", "/machines", "/autopilot", "/home", "/feedback", "/restore-spaces", "/allow", "/alert", "/assistants", "/tell-assistant", "/reach", "/reach/probe", "/coordinator/restart"];

function send(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return response.end();
  const body = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) request.destroy(new Error("request body too large"));
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

function health(service: CollieService, startedAt: number): Json {
  return {
    ok: true, service: "collie", pid: process.pid,
    uptime_ms: Date.now() - startedAt, state_dir: service.stateDir,
    decisions: service.ledger.decisions.length,
  };
}

type Json = Record<string, any>;

/** One HTTP API: the CLI's command routes, plus the ingress route that needs an app key. */
export function apiHandler(service: CollieService) {
  const startedAt = Date.now();
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = (request.url ?? "").split("?")[0];
    const query = new URL(request.url ?? "/", "http://localhost").searchParams;
    let input: Record<string, any> = {};
    try {
      if (request.method === "GET" && url === "/health") return send(response, 200, health(service, startedAt));
      if (request.method === "GET" && url === "/v1/collaboration") return send(response, 200, service.collaboration.snapshot());
      if (request.method === "GET" && url === "/v1/collaboration/definition") {
        const file = query.get("file") ?? "";
        return send(response, 200, service.readDefinition(file));
      }
      if (request.method === "GET" && url === "/spaces") return send(response, 200, { spaces: service.spaceList() });
      if (request.method === "GET" && url === "/apps") return send(response, 200, service.appList());
      if (request.method === "GET" && url === "/ingress") return send(response, 200, service.ingressView());
      if (request.method === "GET" && url === "/ticket/show") {
        return send(response, 200, service.ticketShow({ decision: query.get("decision") ?? undefined, ticket: query.get("ticket") ?? undefined }));
      }
      if (request.method === "GET" && url === "/inbox") return send(response, 200, await service.inboxSnapshot());
      if (request.method === "GET" && url === "/receipts") return send(response, 200, { receipts: service.receiptList(query.get("task") ?? undefined) });
      if (request.method === "GET" && url.startsWith("/receipts/")) {
        return send(response, 200, service.receiptShow(decodeURIComponent(url.slice("/receipts/".length))));
      }
      if (request.method === "GET" && url === "/status") return send(response, 200, await service.status());
      if (request.method === "GET" && url === "/settings/snapshot") {
        return send(response, 200, service.settingsSnapshot());
      }
      if (request.method === "GET" && url === "/settings/workspace") {
        return send(response, 200, service.workspaceSettings({ space: query.get("space") ?? undefined, machine: query.get("machine") ?? undefined }));
      }
      if (request.method === "GET" && url === "/settings/machines") {
        return send(response, 200, await service.machineSettings({ machine: query.get("machine") ?? undefined }));
      }
      if (request.method === "GET" && url.startsWith("/v1/events/")) {
        const status = service.eventStatus(decodeURIComponent(url.slice("/v1/events/".length)));
        return status ? send(response, 200, status) : send(response, 404, { error: "event not found" });
      }
      if (request.method === "POST" && url === "/v1/ingress") return await ingress(service, request, response);

      if (request.method !== "POST") return send(response, 404, { error: "not found" });

      const body = await readBody(request);
      input = JSON.parse(body || "{}");
      if (!localRoutes.includes(url)) return send(response, 404, { error: "not found" });

      if (url === "/source/poll") return send(response, 200, await service.pollSources(typeof input.name === "string" ? input.name : undefined));
      if (url === "/app") return send(response, 200, await service.createApp({ name: input.name, space: input.space }));
      if (url === "/v1/secret") return send(response, 200, await service.writeSecret(input));
      if (url === "/app/rotate") return send(response, 200, await service.rotateApp(input.name));
      if (url === "/app/remove") return send(response, 200, await service.removeApp(input.name));
      if (url === "/auto") return send(response, 200, await service.autoCommand(input.argv));
      if (url === "/machines") return send(response, 200, await service.machinesCommand(input.argv));
      if (url === "/autopilot") return send(response, 200, await service.autopilotCommand(input.argv));
      if (url === "/home") return send(response, 200, await service.homeCommand(input.argv));
      if (url === "/feedback") return send(response, 200, await service.feedbackCommand(input.argv));
      if (url === "/restore-spaces") return send(response, 200, await service.restoreSpaces(input.backup));
      if (url === "/allow") return send(response, 200, await service.allow(input));
      if (url === "/alert") return send(response, 200, await service.alert(input));
      if (url === "/assistants") return send(response, 200, await service.assistants(input));
      if (url === "/tell-assistant") return send(response, 200, await service.tellAssistant(input));
      if (url === "/reach") return send(response, 200, await service.reach(input));
      if (url === "/reach/probe") return send(response, 200, await service.reachProbe(input));
      if (url === "/coordinator/restart") return send(response, 200, await service.restartCoordinator(input));

      const result = url === "/v1/collaboration/reload"
        ? service.reloadCollaboration()
        : url === "/settings/workspace/write"
          ? await service.writeWorkspaceSetting(input)
        : url === "/task"
          ? await service.taskCommand(input.argv)
        : url === "/task/tick"
          ? await service.tickTasks()
        : url === "/task/switch"
          ? await service.switchTask(input)
        : url === "/artifact"
          ? await service.artifactCommand(input.argv, input.cwd, input.env)
        : url === "/coordinator/result"
          ? await service.commitCoordinatorResult({ space: input.space, repodir: input.repodir, result: input.result, turn_id: input.turn_id })
        : url === "/coordinator/retry"
          ? await service.retryMessage(input.message)
        : url === "/reply"
          ? await service.reply(input)
        : url === "/ticket"
          ? await service.createTicket({ space: input.space, repodir: input.repodir, title: input.title, brief: input.brief, kind: input.kind, playbook: input.playbook, key: input.key })
          : url === "/ticket/adopt"
            ? await service.adoptTicket({ space: input.space, task_ref: input.task_ref, title: input.title, brief: input.brief, kind: input.kind, folder: input.folder, object: input.object })
            : await service.deliver(input.decisionId);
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
