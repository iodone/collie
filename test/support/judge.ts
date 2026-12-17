// A judge for tests. The service asks one judge for every input, so a stub that answers only the
// turn under test also has to answer the ones around it: what a person asked for is acted on by
// the same rule the service's own fallback uses, and a receipt waits for the person.

type Json = Record<string, any>;

export const judge = (turn: (job: Json) => Json) => (job: Json): Json => {
  const message = job.message ?? {};
  const intent = message.intent;
  if (intent?.task_ref) {
    return {
      decision: {
        why: "接入已有 task", actions: [],
        run: { kind: intent.kind ?? "build", task_ref: intent.task_ref },
      },
      request: null, message: null,
    };
  }
  if (intent?.kind) {
    const build = intent.kind === "build";
    return {
      decision: {
        why: "新建 ticket",
        actions: [{
          kind: "spawn_task", risk_tags: [],
          spawn: {
            title: message.title, brief_ref: "/tmp/brief.md", base: "current",
            access: build ? "edit" : "read",
            repodir: message.repodir ?? null,
            acceptance: ["brief 里写的目标全部达成"],
            proof_required: build ? ["commit:*"] : [],
          },
        }],
        run: { kind: intent.kind },
      },
      request: null, message: null,
    };
  }
  if (message.source === "collie") {
    return {
      decision: {
        why: "任务已 ready，等待人验收", actions: [{ kind: "noop", risk_tags: [] }],
        run: { kind: "build", task_ref: message.object?.id ?? null },
      },
      request: null, message: null,
    };
  }
  return turn(job);
};
