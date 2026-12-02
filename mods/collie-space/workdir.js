export const INITIAL_WORKDIR = "";

export async function submitWorkdir(folder, { exists, submit, display = (value) => value }) {
  if (!folder) return { error: "Choose a folder." };
  if (!await exists(folder)) return { error: `Folder doesn't exist: ${display(folder)}` };
  await submit(folder);
  return { ok: true };
}
