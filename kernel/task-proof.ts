// A task's proof artifact: which artifact is it, and what a proof has to be.
// Pure: the folder's artifacts are passed in, newest first.

export type Json = Record<string, any>;

/** The explicitly bound proof artifact, {id, title}: --proof selects it directly; otherwise the
 *  newest artifact for this canonical task ref with Proof in its title. */
export function findProof(artifacts: Json[], ref: string, given?: string): { id: string; title: string } | null {
  const wanted = ref.toUpperCase();
  let found: Json | undefined;
  if (given) {
    const id = given.trim();
    found = artifacts.find((artifact) => artifact.id === id);
    if (!found) throw new Error(`No artifact ${id} in this folder (collie artifact list shows them).`);
  } else {
    found = artifacts.find((artifact) => String(artifact.task ?? "").toUpperCase() === wanted && /\bproof\b/i.test(String(artifact.title ?? "")));
  }
  if (!found) return null;
  const files: string[] = found.files ?? [];
  if (files.includes("main.js") || !files.includes("recipe.json")) {
    throw new Error(`Your proof ${found.id} is a custom panel, which the person can't open on their phone. Make it a recipe `
      + `(recipe.json; \`collie artifact guide\`, A task's proof), \`collie artifact update ${found.id} <dir>\`, then run ready again.`);
  }
  return { id: found.id, title: found.title ?? found.id };
}
