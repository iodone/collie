// Writing the brief a dispatch was rendered into. IO only; the words are the kernel's.

import type { Database } from "bun:sqlite";
import { briefText, type BriefCatalog, type BriefPlaybook } from "../../kernel/brief.ts";
import type { Dispatch } from "../../kernel/ingress.ts";

/** What a brief's ref starts with: the row it names, not a path on disk. */
export const BRIEF_REF = "collie:brief:";

/** Renders the trusted brief an agent is handed into the database, and returns the ref that names
 *  it. The brief is words Collie wrote, so the Task adapter takes them as they are. */
export function renderBrief(
  db: Database,
  dispatch: Dispatch,
  decision: Record<string, any>,
  folder: string,
  playbook?: BriefPlaybook,
  driverPrompt?: string,
  catalog?: BriefCatalog,
  cliSkill?: string,
): string {
  const id = String((dispatch.message ?? (dispatch as Record<string, any>).event).id);
  db.run("INSERT OR REPLACE INTO briefs (id, body) VALUES (?, ?)",
    id, briefText(dispatch, decision, folder, playbook, driverPrompt, catalog, cliSkill));
  return `${BRIEF_REF}${id}`;
}

/** The brief a ref names, or null when it names none. */
export function readBrief(db: Database, ref: string): string | null {
  if (!ref.startsWith(BRIEF_REF)) return null;
  const found = db.query("SELECT body FROM briefs WHERE id = ?").get(ref.slice(BRIEF_REF.length)) as { body: string } | null;
  return found?.body ?? null;
}
