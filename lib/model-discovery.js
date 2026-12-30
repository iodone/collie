// What the agent CLIs themselves say they can run: `codex app-server` and `claude` answer a
// model list over their own stdin/stdout protocol, `omp models --json` prints JSON, and
// `pi --list-models` prints a table, so this asks them instead of hardcoding names.
// The source is a program, not a function, because it runs where the agent does — on the machine
// `defaults(kind, machine)` names — and it needs the CLI's own environment.
//
// Run as `bun -e <this> <kind>`; prints one JSON array on stdout, or nothing usable when the CLI
// does not answer, which the caller treats as "keep what the config says".

export const MODEL_DISCOVERY = String.raw`
const kind = process.argv[1];
let models = [];
const run = async (command, ms = 20000) => {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  let timer;
  try {
    return await Promise.race([
      new Response(child.stdout).text().catch(() => ""),
      new Promise((resolve) => { timer = setTimeout(() => resolve(""), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
};
if (kind === "omp") {
  try {
    const data = JSON.parse(await run(["omp", "models", "--json"]));
    models = (data.models || []).filter((m) => m.selector || m.id).map((m) => ({
      id: m.selector || m.id,
      label: m.name || m.id || m.selector,
      efforts: m.thinking || [],
      defaultEffort: null,
      fast: Boolean((m.serviceTiers ?? []).length || m.additionalSpeedTiers),
    }));
  } catch {}
} else if (kind === "pi") {
  try {
    const lines = (await run(["pi", "--list-models"])).split("\n").map((line) => line.trim());
    const at = lines.findIndex((line) => /^provider\s+model\b/.test(line));
    const columns = at < 0 ? [] : lines[at].split(/\s+/);
    const provider = columns.indexOf("provider");
    const model = columns.indexOf("model");
    const thinking = columns.indexOf("thinking");
    models = (at < 0 ? [] : lines.slice(at + 1)).map((line) => line.split(/\s+/))
      .filter((parts) => provider >= 0 && model >= 0 && parts.length > Math.max(provider, model) && parts[provider] && parts[model])
      .map((parts) => ({
        id: parts[provider] + "/" + parts[model],
        label: parts[model],
        efforts: thinking >= 0 && parts[thinking] === "yes" ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"] : ["off"],
        defaultEffort: null,
        fast: false,
      }));
  } catch {}
} else {
  const command = kind === "codex"
    ? ["codex", "app-server"]
    : ["claude", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "-p", ""];
  const messages = kind === "codex"
    ? [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "collie", version: "0.1.0" } } },
        { jsonrpc: "2.0", method: "initialized", params: {} },
        { jsonrpc: "2.0", id: 2, method: "model/list", params: { includeHidden: false, limit: 100 } },
      ]
    : [{ type: "control_request", request_id: "1", request: { subtype: "list_models" } }];

  const child = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  let found = [];
  try {
    for (const message of messages) child.stdin.write(JSON.stringify(message) + "\n");
    child.stdin.flush();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    const deadline = Date.now() + 20000;
    let buffer = "";
    let timer = null;
    outer: while (Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); }),
      ]);
      clearTimeout(timer);
      if (!chunk || chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (kind === "codex" && event.id === 2 && event.result) { found = event.result.data || []; break outer; }
        if (kind === "claude" && event.type === "control_response") { found = event.response?.response?.models || []; break outer; }
      }
    }
  } finally {
    child.kill();
    await child.exited;
  }

  models = found.map((model) => {
    if (kind === "codex") {
      if (!model.id) throw new Error("a codex model without an id");
      return {
        id: model.id,
        label: model.displayName || model.id,
        efforts: (model.supportedReasoningEfforts || []).map((effort) => effort.reasoningEffort),
        defaultEffort: model.defaultReasoningEffort ?? null,
        fast: Boolean(model.additionalSpeedTiers || model.serviceTiers),
      };
    }
    if (!model.value) throw new Error("a claude model without a value");
    return {
      id: model.value,
      label: model.displayName || model.value,
      efforts: model.supportedEffortLevels || [],
      defaultEffort: null,
      fast: false,
    };
  });
}
console.log(JSON.stringify(models));
`;
