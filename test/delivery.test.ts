import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverGitlab } from "../plugins/delivery/gitlab.ts";
import { deliverGithub } from "../plugins/delivery/github.ts";
import { deliverIm } from "../plugins/delivery/im.ts";

const fixture = JSON.parse(await readFile(new URL("../protocol/fixtures/decision.json", import.meta.url), "utf8"));
const temp = await mkdtemp(join(tmpdir(), "collie-delivery-"));
let payloadSequence = 0;

afterAll(async () => rm(temp, { recursive: true, force: true }));

async function payloadRef(value: Record<string, unknown>): Promise<string> {
  const path = join(temp, `payload-${payloadSequence++}.json`);
  await writeFile(path, JSON.stringify(value));
  return path;
}

function decisionWithEmit(target: string, op: string, ref: string, tags: string[] = []) {
  const decision = structuredClone(fixture);
  decision.actions.push({
    kind: "emit_command",
    risk_tags: tags,
    egress: { target, op, payload_ref: ref },
  });
  return decision;
}

function mockRunner() {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args: string[]) => {
      calls.push(args);
      return { ok: true };
    },
  };
}

describe("plugins/delivery", () => {
  test("GitLab 按 mock 边界发 MR 评论，正文只来自 payload 文件", async () => {
    const ref = await payloadRef({ repo: "example/herdr", id: 93, body: "reviewed\nready" });
    const fake = mockRunner();
    const output = await deliverGitlab(decisionWithEmit("gitlab", "comment", ref, ["outbound_message"]), { run: fake.run });

    expect(output).toEqual({ ok: true });
    expect(fake.calls).toEqual([["mr", "note", "93", "--repo", "example/herdr", "--message", "reviewed\nready"]]);
  });

  test("GitLab merge 固定 head，close 走 issue 命令面", async () => {
    const sha = "a".repeat(40);
    const mergeRef = await payloadRef({ repo: "example/herdr", id: "93", sha, merge_method: "squash" });
    const merge = mockRunner();
    await deliverGitlab(decisionWithEmit("gitlab", "merge", mergeRef), { run: merge.run });
    expect(merge.calls[0]).toEqual([
      "mr", "merge", "93", "--repo", "example/herdr", "--yes", "--squash", "--sha", sha,
    ]);

    const closeRef = await payloadRef({ repo: "example/herdr", id: 17 });
    const close = mockRunner();
    const decision = decisionWithEmit("gitlab", "close", closeRef);
    decision.occurrence = { ...decision.occurrence, kind: "issue", object_key: "issue:17" };
    await deliverGitlab(decision, { run: close.run });
    expect(close.calls[0]).toEqual(["issue", "close", "17", "--repo", "example/herdr"]);
  });

  test("GitHub 调用 PR comment/merge，参数不经过 shell", async () => {
    const commentRef = await payloadRef({ repo: "iodone/herdr", id: 42, body: "done; $(not-a-shell)" });
    const comment = mockRunner();
    await deliverGithub(decisionWithEmit("github", "comment", commentRef, ["outbound_message"]), { run: comment.run });
    expect(comment.calls).toEqual([["pr", "comment", "42", "--repo", "iodone/herdr", "--body", "done; $(not-a-shell)"]]);

    const sha = "b".repeat(40);
    const mergeRef = await payloadRef({ repo: "iodone/herdr", id: 42, sha, merge_method: "rebase" });
    const merge = mockRunner();
    await deliverGithub(decisionWithEmit("github", "merge", mergeRef), { run: merge.run });
    expect(merge.calls[0]).toEqual([
      "pr", "merge", "42", "--repo", "iodone/herdr", "--rebase", "--match-head-commit", sha,
    ]);
  });

  test("IM 使用明确收件人与身份调用 lark-cli 边界", async () => {
    const ref = await payloadRef({ chat_id: "oc_test", text: "MR ready", as: "bot" });
    const fake = mockRunner();
    await deliverIm(decisionWithEmit("im", "notify", ref, ["outbound_message"]), { run: fake.run });
    expect(fake.calls).toEqual([["im", "+messages-send", "--chat-id", "oc_test", "--text", "MR ready", "--as", "bot"]]);
  });

  test("adapter 不推断授权：缺少或重复目标 action 时 runner 零调用", async () => {
    const noAction = mockRunner();
    await expect(deliverGitlab(structuredClone(fixture), { run: noAction.run })).rejects.toThrow("exactly one gitlab");
    expect(noAction.calls).toEqual([]);

    const ref = await payloadRef({ repo: "example/herdr", id: 93, body: "no" });
    const duplicated = decisionWithEmit("gitlab", "comment", ref);
    duplicated.actions.push(duplicated.actions.at(-1));
    const duplicateRunner = mockRunner();
    await expect(deliverGitlab(duplicated, { run: duplicateRunner.run })).rejects.toThrow("exactly one gitlab");
    expect(duplicateRunner.calls).toEqual([]);
  });

  test("payload_ref 只接受绝对路径，拒绝时 runner 零调用", async () => {
    const decision = decisionWithEmit("github", "comment", "relative/payload.json", ["outbound_message"]);
    const fake = mockRunner();
    await expect(deliverGithub(decision, { run: fake.run })).rejects.toThrow("absolute path");
    expect(fake.calls).toEqual([]);
  });
});
