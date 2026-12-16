// The service's one API on a free port, as the CLI and the mods reach it.

import type { Server } from "node:http";
import { startApiServer } from "../../service/answer-server.ts";
import type { CollieService } from "../../service/main.ts";

/** Start the API and wait until it listens; `base` is where the CLI would find it. */
export async function serveApi(service: CollieService): Promise<{ base: string; server: Server }> {
  const server = startApiServer(service, 0, "127.0.0.1");
  await new Promise<void>((resolve) => { if (server.listening) resolve(); else server.once("listening", () => resolve()); });
  const { port } = server.address() as { port: number };
  return { base: `http://127.0.0.1:${port}`, server };
}
