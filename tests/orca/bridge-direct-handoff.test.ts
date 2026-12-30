// Bridge 3.7.2：四类任务协同指令直接在 Orca 里给 Bot 开新话题，发出去就回执，不等答复、不解析答复。
// 真跑单文件脚本 + 假 orca + 本机假 OA，看它发出的信与回执。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { BRIDGE_SENDER, taskTopicTitle } from "../../scripts/orca/oa-orca-bridge.mjs";
import type { FakeOrcaRoute } from "./fake-orca-cli";
import { BridgeMachine, FakeOa, runBridgeOnce } from "./fake-bridge-run";

const BOT = "bot-mimo";
const TOPIC = "11111111-2222-4333-8444-555555555555";
const TASK_ID = "cmtask31";
const TASK_CONTEXT = {
  taskId: TASK_ID,
  taskCode: "PRJ001-31",
  projectCode: "PRJ001",
  projectName: "OA 系统",
  title: "任务列表支持导出",
  priority: "HIGH",
  description: "导出当前筛选结果。\n密钥 sk-abcdefghijklmnopqrstuvwx 不要外传。",
  acceptanceNotes: "- 5000 行以内 10 秒导完",
  targetRepo: { id: "r1", orcaRepoId: "repo-oa", displayName: "oa-suite", baseBranch: "develop" },
  currentPlanVersion: 0,
  questions: [{ id: "q1", question: "导出哪种格式？", options: [] }],
  answers: { answers: [{ questionId: "q1", selected: ["CSV"], note: "要带 BOM" }], extraFeedback: "手机端不用做" },
  docs: [],
  attachments: [],
};
const SENT = { message: { id: "msg_1", from_handle: BRIDGE_SENDER, to_handle: `orca_session_id:${TOPIC}` } };
/** Bot 在新话题里的各种反应：都不该影响回执 */
const REACTIONS: Record<string, FakeOrcaRoute> = {
  "NO_REPLY": { prefix: "agent read", result: { state: "done", entries: [{ kind: "message", role: "assistant", text: "NO_REPLY" }] } },
  "非 JSON 追问": { prefix: "agent read", result: { state: "done", entries: [{ kind: "message", role: "assistant", text: "先问一句：导出给谁用？" }] } },
  "一直没回": { prefix: "agent read", result: { state: "working", entries: [] } },
  "terminal_not_found": { prefix: "agent read", error: { code: "terminal_not_found", message: "terminal_not_found" } },
};
const routes = (reaction: keyof typeof REACTIONS): FakeOrcaRoute[] => [{ prefix: "orchestration send", result: SENT }, REACTIONS[reaction]];

const taskPayload = { taskId: TASK_ID, taskCode: "PRJ001-31", orcaRepoId: "repo-oa", baseBranch: "develop", orcaBotId: BOT, botName: "Mimo" };
const CASES: { commandType: string; payload: Record<string, unknown>; reaction: keyof typeof REACTIONS; contains: RegExp[] }[] = [
  { commandType: "task.plan_requested", payload: taskPayload, reaction: "NO_REPLY", contains: [/OA 系统/, /oa-suite/, /develop/, /5000 行以内 10 秒导完/] },
  { commandType: "task.plan_feedback", payload: taskPayload, reaction: "非 JSON 追问", contains: [/导出哪种格式？/, /CSV/, /要带 BOM/, /手机端不用做/] },
  {
    commandType: "task.deliver_requested",
    payload: { taskId: TASK_ID, taskCode: "PRJ001-31", projectName: "OA 系统", projectCode: "PRJ001", orcaBotId: BOT, botName: "Mimo", takeoverRole: "assignee", title: "任务列表支持导出", brief: "导出当前筛选结果。" },
    reaction: "一直没回",
    contains: [/OA 系统/],
  },
  { commandType: "task.bot_consult", payload: { ...taskPayload, prompt: "CSV 大文件会不会卡住页面？" }, reaction: "terminal_not_found", contains: [/CSV 大文件会不会卡住页面？/, /5000 行以内 10 秒导完/] },
];

const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

let dir = "";
let oa: FakeOa;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-bridge-handoff-"));
  oa = new FakeOa(TASK_CONTEXT);
  await oa.start();
});
after(async () => {
  await oa.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("四类任务协同指令：发完即回执", () => {
  for (const c of CASES) {
    it(`${c.commandType}：Bot ${c.reaction}，照样立即完成`, async () => {
      const id = c.commandType.replace(".", "-");
      const { settled, sends, calls } = await runBridgeOnce(oa, path.join(dir, id), { id, commandType: c.commandType, taskId: TASK_ID, payload: c.payload }, routes(c.reaction));

      assert.equal(settled.action, "complete", JSON.stringify(settled.body));
      assert.equal(calls.some((x) => x.args[0] === "agent"), false, "不读会话、不等答复");
      assert.equal(calls.some((x) => ["worktree", "repo", "project"].includes(x.args[0])), false, "不碰任何仓库");
      assert.equal(sends.length, 1, "恰好开一个话题");

      const { args, body } = sends[0];
      assert.equal(argAfter(args, "--from"), BRIDGE_SENDER);
      assert.equal(argAfter(args, "--to"), `bot:${BOT}`);
      assert.equal(argAfter(args, "--chat"), "new");
      assert.ok(args.includes("--subject=[OA] PRJ001-31 任务列表支持导出"), args.join(" "));

      assert.ok(body?.startsWith("/grill-me PRJ001-31 任务列表支持导出\n"), body ?? "没有正文");
      for (const re of [...c.contains, /导出当前筛选结果/]) assert.match(body!, re);
      assert.doesNotMatch(body!, /refinedSpecMarkdown|planMarkdown|JSON|严禁|不要修改|UNTRUSTED/);
      assert.doesNotMatch(body!, /sk-abcdefghijklmnop/, "密钥照样遮蔽");
      const lastLine = body!.trimEnd().split("\n").at(-1)!;
      assert.equal(lastLine, `OA 任务：PRJ001-31（ID：${TASK_ID}），${oa.url}/pms/tasks/${TASK_ID}（如需回写评论或更新状态，可按需使用 oa-task CLI）`);

      const receipt = settled.body as Record<string, unknown> & { session: Record<string, unknown> };
      assert.equal(receipt.handedOff, true);
      assert.equal(receipt.topicTitle, "[OA] PRJ001-31 任务列表支持导出");
      assert.equal(receipt.orcaSessionId, TOPIC);
      assert.equal(receipt.orcaBotId, BOT);
      assert.equal(receipt.session.orcaSessionId, TOPIC);
      for (const key of ["refinedSpecMarkdown", "planMarkdown", "questions", "reportMarkdown", "replyText"]) assert.equal(key in receipt, false, key);
    });
  }
});

describe("同一条指令不会开第二个话题", () => {
  const plan = (id: string, over: Record<string, unknown> = {}) => ({ id, commandType: "task.plan_requested", taskId: TASK_ID, payload: taskPayload, ...over });

  it("回执没送到 OA：桥接器重启后重领，按已送达补回执", async () => {
    const machine = new BridgeMachine(oa, path.join(dir, "lost-receipt"), routes("一直没回"));
    oa.rejectCompletes = 1;
    const first = await machine.run(plan("lost-receipt"));
    assert.equal(first.settled, undefined, "第一次的回执被拒收");
    const second = await machine.run(plan("lost-receipt"));
    assert.equal(second.sends.length, 1, "两次一共只开了一个话题");
    assert.equal(second.settled?.action, "complete");
    assert.equal(second.settled?.body.orcaSessionId, TOPIC);
    assert.equal(second.settled?.body.topicTitle, "[OA] PRJ001-31 任务列表支持导出");
  });

  it("本机状态丢了，指令检查点里有「已发」记录也一样", async () => {
    const before = oa.progress.length;
    await runBridgeOnce(oa, path.join(dir, "cp-1"), plan("cp-1"), routes("一直没回"));
    const checkpoint = oa.progress.slice(before).find((p) => p.checkpoint)?.checkpoint;
    assert.ok(checkpoint, "发出后把已发记录写进指令检查点");
    const again = await runBridgeOnce(oa, path.join(dir, "cp-2"), plan("cp-2", { checkpoint }), routes("一直没回"));
    assert.equal(again.sends.length, 0);
    assert.equal(again.settled.action, "complete");
    assert.equal(again.settled.body.orcaSessionId, TOPIC);
  });

  it("3.7.1 开过话题但没等到答复的指令，升级后重领也不重发", async () => {
    const res = await runBridgeOnce(oa, path.join(dir, "from-371"), plan("from-371", { checkpoint: { topicSessionId: TOPIC } }), routes("NO_REPLY"));
    assert.equal(res.sends.length, 0);
    assert.equal(res.settled.action, "complete");
    assert.equal(res.settled.body.orcaSessionId, TOPIC);
  });

  it("重试或再发一轮是新的 commandId，会开新话题", async () => {
    const machine = new BridgeMachine(oa, path.join(dir, "two-rounds"), routes("NO_REPLY"));
    await machine.run(plan("round-1"));
    assert.equal((await machine.run(plan("round-2"))).sends.length, 2);
  });

  it("没发出去才算失败，写明 orca 给的原因", async () => {
    const refused: FakeOrcaRoute[] = [{ prefix: "orchestration send", error: { code: "runtime_error", message: "There is no bot named bot-mimo" } }];
    const { settled } = await runBridgeOnce(oa, path.join(dir, "refused"), plan("refused"), refused);
    assert.equal(settled.action, "fail");
    assert.match(JSON.stringify(settled.body), /There is no bot named/);
  });
});

describe("话题标题", () => {
  it("没有编号时只写标题；换行压成空格；太长就截断", () => {
    assert.equal(taskTopicTitle(null, "整理发布说明"), "[OA] 整理发布说明");
    assert.equal(taskTopicTitle("PRJ001-31", "第一行\n第二行"), "[OA] PRJ001-31 第一行 第二行");
    const long = taskTopicTitle("PRJ001-31", "长".repeat(200));
    assert.equal([...long].length, 80);
    assert.match(long, /^\[OA\] PRJ001-31 长+…$/);
  });
});
