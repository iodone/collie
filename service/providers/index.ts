import type { Provider } from "./types.ts";
import { gitlab } from "./gitlab.ts";
import { github } from "./github.ts";

/** The systems Collie can read, by name. A new one is one more file here and one line below. */
export const providers: Record<string, Provider> = { gitlab, github };

export function providerFor(name: string | undefined): Provider {
  return providers[name ?? "gitlab"] ?? gitlab;
}

export type { Provider } from "./types.ts";
