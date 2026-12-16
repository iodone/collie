// Writing the brief a dispatch was rendered into. IO only; the words are the kernel's.

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { briefText, type BriefCatalog, type BriefPlaybook } from "../../kernel/brief.ts";
import type { Dispatch } from "../../kernel/ingress.ts";

/** Writes `<directory>/<message id>.md` — the trusted brief an agent is handed — and returns its path. */
export function renderBrief(
  dispatch: Dispatch,
  decision: Record<string, any>,
  directory: string,
  folder: string,
  playbook?: BriefPlaybook,
  driverPrompt?: string,
  catalog?: BriefCatalog,
  cliSkill?: string,
): string {
  const path = resolve(directory, `${(dispatch.message ?? (dispatch as Record<string, any>).event).id}.md`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path, briefText(dispatch, decision, folder, playbook, driverPrompt, catalog, cliSkill), { mode: 0o600 });
  return path;
}
