// The service's one API on a free port; a test hands `base` to the CLI as COLLIE_API_URL.

import type { Server } from "node:http";
import { startApiServer, type ApiOptions } from "../../service/answer-server.ts";
import type { CollieService } from "../../service/main.ts";

/** Start the API and wait until it listens; `base` is where it answers. */
export async function serveApi(service: CollieService, options: ApiOptions = {}): Promise<{ base: string; server: Server }> {
  const server = startApiServer(service, 0, "127.0.0.1", options);
  await new Promise<void>((resolve) => { if (server.listening) resolve(); else server.once("listening", () => resolve()); });
  const { port } = server.address() as { port: number };
  return { base: `http://127.0.0.1:${port}`, server };
}
