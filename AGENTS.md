# Collie · Agent 规则

本文件只写**在这个仓库里干活必须遵守的**。通用规则见 workspace 的 `AGENTS.md`。

每一条都对应一次真实返工。改代码前先读一遍。

---

## 界面改动

1. **先操作，再改代码。** 目标页面在真实窗口里从头到尾走一遍（或用 `mods/collie-settings/tests/workspace-e2e.test.js` 的 harness 渲染出全部文本节点），列出「预期 vs 实际」，一次改完。读代码看不出「点了没反应」这类缺陷。

2. **一个症状 = 一整条路径。** 收到「X 不工作」，先把路径列全：写入 → 落盘 → 检查 → 快照 → 页面读 → 显示 → 错误。逐环节核对，不修到症状消失就停。「保存后没原因」这一句背后曾经是四个独立缺陷。

3. **语义不确定就问一句。** 「每个 repo 一条错误」可能是「去重」，也可能是「只留一处」。30 秒问清，不要猜着改。

4. **一个原因只显示一处。** 徽章说了，下面的行就不再说。不要靠去重、截断 URL 之类的加工去掩盖重复 —— 先问要哪一处。

5. **每个可编辑字段必须能标脏。** `InputState` 没有 `on("change")` 就等于 `unsaved` 不出现、Save 永远灰着。字段也不许挂在 `blur` 上自动保存 —— 那让「未保存」这个状态根本不存在。

---

## 写操作

6. **写完必须在返回之前把结果算完。** 写 token / 连接 / 仓库之后，`refreshChecks(true)` 和 `refreshSettingsSnapshot()` 都要 `await`。任何 `void this.refresh…()` 都是「点了半天没反应」。

7. **局部更新用合并，不用覆盖。** `group[name] = { ...group[name], ...input.value }`。整对象覆盖会丢掉 `token_ref` 这类没提到的字段，token 就烂在 vault 里。

8. **顺序：先连接，后 token。** service 拒绝给不存在的连接写 token（`no connection <name>`）。页面的 `flushConnection` 就是这个顺序。

---

## 验证

9. **改行为先写断言。** 「保存后立刻有 reason」必须有测试，不能只靠人眼。`test/settings-write.test.ts` 是这类断言的落点。

10. **只跑目标测试**，通过后再安装。不要每次小改都跑全套 + 安装 + 推送。

11. **安装后必须重启 service。** `install.sh` 只拷文件，不重启进程。`collie doctor` 会报 `running service predates the installed code: restart it`；看到这条先重启，再验证任何运行时行为。

---

## 不要做

- 不要为了「看起来干净」加去重 / 截断 / 缩写逻辑，先问清要什么。
- 不要在没确认进程是新的情况下断言运行时行为。
- 不要把一次返工写成两个提交（「先 A 再改 A」）。
