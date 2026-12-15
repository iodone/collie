import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CollieService } from "./main.ts";
import { clientAuth, loadIngressConfig, secretOf } from "./ingress-config.ts";
import { sourceEvent, verifySource } from "./sources.ts";
import { intakeEvent } from "./intake.ts";

const MAX_BODY = 1_048_576;
const routes = ["/coordinator/result", "/coordinator/retry", "/reply", "/ticket", "/ticket/adopt", "/deliver", "/task", "/task/tick", "/task/switch", "/auto", "/machines", "/autopilot", "/home", "/feedback", "/restore-spaces", "/allow", "/alert", "/assistants", "/tell-assistant", "/reach", "/reach/probe", "/artifact", "/v1/secret", "/coordinator/restart", "/v1/ingress", "/v1/collaboration/reload"];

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

/** One HTTP surface for the Unix socket and the optional ingress listener. */
export function serviceHandler(service: CollieService, { requireClientAuth = false, requireSecrets = false, ingressOnly = false }: { requireClientAuth?: boolean; requireSecrets?: boolean; ingressOnly?: boolean } = {}) {
  const startedAt = Date.now();
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = (request.url ?? "").split("?")[0];
    const query = new URL(request.url ?? "/", "http://localhost").searchParams;
    // The TCP ingress listener exposes only the two external ingress contracts. Local
    // command routes (/ticket, /coordinator/result, /reply, ...) stay on the Unix socket.
    if (ingressOnly && url !== "/v1/ingress" && !url.startsWith("/v1/in/") && url !== "/health") {
      return send(response, 404, { error: "not found" });
    }
    let input: Record<string, any> = {};
    try {
      if (request.method === "GET" && url === "/health") {
        send(response, 200, {
          ok: true, service: "collie", pid: process.pid,
          uptime_ms: Date.now() - startedAt, state_dir: service.stateDir,
          decisions: service.ledger.decisions.length,
        });
        return;
      }
      if (request.method === "GET" && url === "/v1/collaboration") {
        return send(response, 200, service.collaboration.snapshot());
      }
      if (request.method === "GET" && url === "/ticket/show") {
        return send(response, 200, service.ticketShow({ decision: query.get("decision") ?? undefined, ticket: query.get("ticket") ?? undefined }));
      }
      if (request.method === "GET" && url === "/settings/workspace") {
        return send(response, 200, service.workspaceSettings({ space: query.get("space") ?? undefined, machine: query.get("machine") ?? undefined }));
      }
      if (request.method === "GET" && url === "/settings/machines") {
        return send(response, 200, await service.machineSettings({ machine: query.get("machine") ?? undefined }));
      }
      if (request.method === "GET" && url === "/inbox") {
        return send(response, 200, await service.inboxSnapshot());
      }
      if (request.method === "GET" && url === "/receipts") {
        return send(response, 200, { receipts: service.receiptList(query.get("task") ?? undefined) });
      }
      if (request.method === "GET" && url.startsWith("/receipts/")) {
        return send(response, 200, service.receiptShow(decodeURIComponent(url.slice("/receipts/".length))));
      }
      if (request.method === "GET" && url === "/status") {
        return send(response, 200, await service.status());
      }
      if (request.method === "GET" && url.startsWith("/v1/events/")) {
        const id = decodeURIComponent(url.slice("/v1/events/".length));
        const status = service.eventStatus(id);
        if (!status) return send(response, 404, { error: "event not found" });
        send(response, 200, status);
        return;
      }
      if (request.method !== "POST") return send(response, 404, { error: "not found" });

      const body = await readBody(request);
      input = JSON.parse(body || "{}");

      if (url.startsWith("/v1/in/")) {
        const name = decodeURIComponent(url.slice("/v1/in/".length));
        const config = loadIngressConfig(service.configDir);
        const source = config.sources?.[name];
        if (!source || source.enabled === false) return send(response, 404, { error: "source not configured" });
        const adapter = source.adapter ?? name;
        if ((requireSecrets && !secretOf(source)) || !verifySource(adapter, request.headers, body, secretOf(source))) return send(response, 401, { error: "bad source signature" });
        const event = sourceEvent(adapter, source, request.headers, body, service.stateDir);
        return send(response, 200, await service.handleEvent(event));
      }

      if (!routes.includes(url)) return send(response, 404, { error: "not found" });
      if (url === "/v1/ingress") {
        const config = loadIngressConfig(service.configDir);
        // A local socket with no configured clients is trusted; any remote listener must configure a client token.
        const auth = clientAuth(config, request.headers.authorization);
        if ((requireClientAuth || Object.keys(config.clients ?? {}).length) && !auth.ok) {
          return send(response, 401, { error: "bad ingress token" });
        }
        const clientSpace = auth.ok && auth.client ? config.clients?.[auth.client]?.space : undefined;
        const hasSpace = Boolean(input.space) || (Array.isArray(input.space_candidates) && input.space_candidates.length > 0);
        const eventInput = clientSpace && !hasSpace ? { ...input, space_candidates: [clientSpace] } : input;
        return send(response, 200, await service.handleEvent(intakeEvent(eventInput, service.stateDir)));
      }

      const result = url === "/v1/collaboration/reload"
        ? service.reloadCollaboration()
        : url === "/task"
          ? await service.taskCommand(input.argv)
        : url === "/task/tick"
          ? await service.tickTasks()
        : url === "/task/switch"
          ? await service.switchTask(input)
        : url === "/auto"
          ? await service.autoCommand(input.argv)
        : url === "/machines"
          ? await service.machinesCommand(input.argv)
        : url === "/autopilot"
          ? await service.autopilotCommand(input.argv)
        : url === "/home"
          ? await service.homeCommand(input.argv)
        : url === "/feedback"
          ? await service.feedbackCommand(input.argv)
        : url === "/restore-spaces"
          ? await service.restoreSpaces(input.backup)
        : url === "/allow"
          ? await service.allow(input)
        : url === "/alert"
          ? await service.alert(input)
        : url === "/assistants"
          ? await service.assistants(input)
        : url === "/tell-assistant"
          ? await service.tellAssistant(input)
        : url === "/reach"
          ? await service.reach(input)
        : url === "/reach/probe"
          ? await service.reachProbe(input)
        : url === "/v1/secret"
          ? await service.writeSecret(input)
        : url === "/artifact"
          ? await service.artifactCommand(input.argv, input.cwd, input.env)
        : url === "/coordinator/restart"
          ? await service.restartCoordinator(input)
        : url === "/coordinator/result"
          ? await service.commitCoordinatorResult({ space: input.space, project: input.project, result: input.result, turn_id: input.turn_id })
        : url === "/coordinator/retry"
          ? await service.retryMessage(input.message)
        : url === "/reply"
          ? await service.reply(input)
        : url === "/ticket"
          ? await service.createTicket({ space: input.space, project: input.project, title: input.title, brief: input.brief, kind: input.kind, playbook: input.playbook })
          : url === "/ticket/adopt"
            ? await service.adoptTicket({ space: input.space, task_ref: input.task_ref, title: input.title, brief: input.brief, kind: input.kind })
            : await service.deliver(input.decisionId);
      send(response, 200, result);
    } catch (error) {
      send(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}

export function startAnswerServer(service: CollieService, socketPath: string) {
  return createServer(serviceHandler(service)).listen(socketPath);
}

/** Optional TCP ingress; intended for clients that cannot reach the local Unix socket. */
export function startIngressServer(service: CollieService, port: number, host = "127.0.0.1") {
  return createServer(serviceHandler(service, { requireClientAuth: true, requireSecrets: true, ingressOnly: true })).listen(port, host);
}
