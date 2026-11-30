// The tick wrapper's observable command sequence with its runtime dependencies injected.
export async function runTick({ exec, cli }) {
  await exec(cli, ["service", "tick", "--json"]).catch(() => {});
}
