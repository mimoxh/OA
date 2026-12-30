// Bridge 3.7.1：插件后台进程没有任何 Orca 会话或终端，`orca orchestration send` 不带发件人会报 no_active_sender_terminal。
// 真跑单文件脚本（--run-commands）+ 假 orca（发件人 / 类型检查与真实 CLI 1.4.327 一致）+ 本机假 OA，逐个走遍所有会发信的指令。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { BRIDGE_SENDER, childEnvFor, executeClaimedCommand, orchestrationSendArgs, readSendReceipt } from "../../scripts/orca/oa-orca-bridge.mjs";
import type { FakeOrcaRoute } from "./fake-orca-cli";
import { backgroundEnv, BRIDGE_SCRIPT, FakeOa, runBridgeOnce } from "./fake-bridge-run";

const ROOT = path.resolve(__dirname, "../..");
const BOT = "bot-mimo";
const TOPIC = "11111111-2222-4333-8444-555555555555";
const REPLY = "### 方案";
const TASK_CONTEXT = { taskId: "t1", taskCode: "OA-1", projectCode: "OA", projectName: "OA", title: "补齐导出", priority: "HIGH", description: "说明", docs: [], attachments: [] };

/** `orchestration send --full --json` 的真实形状：新话题的会话 id 只在 message.to_handle 里 */
const SENT = { message: { id: "msg_1", from_handle: BRIDGE_SENDER, to_handle: `orca_session_id:${TOPIC}` } };
const answered = (text: string) => ({ state: "done", entries: [{ kind: "message", role: "assistant", text }] });
const ROUTES: FakeOrcaRoute[] = [
  { prefix: "orchestration send", result: SENT },
  { prefix: "agent read", result: answered(REPLY) },
  { prefix: "repo list", result: { repos: [{ id: "repo-oa", path: ROOT }] } },
  { prefix: "bot item show", result: { item: { uid: "item-1", number: 7, title: "拍板", status: "needs_you", version: 1, question: { eventId: "ev1", text: "？" } } } },
];

const taskPayload = { taskId: "t1", taskCode: "OA-1", orcaRepoId: "repo-oa", baseBranch: "develop", orcaBotId: BOT, botName: "Mimo" };
/** 每一种会让桥接器发信的指令：payload、收件人、消息类型、是否新开话题、标题 */
const CASES: { commandType: string; payload: Record<string, unknown>; to: string; type: string; newTopic: boolean; subject: RegExp }[] = [
  { commandType: "task.plan_requested", payload: taskPayload, to: `bot:${BOT}`, type: "question", newTopic: true, subject: /^\[OA\] OA-1 补齐导出$/ },
  { commandType: "task.plan_feedback", payload: taskPayload, to: `bot:${BOT}`, type: "question", newTopic: true, subject: /^\[OA\] OA-1 补齐导出$/ },
  { commandType: "task.deliver_requested", payload: { ...taskPayload, title: "补齐导出", brief: "说明" }, to: `bot:${BOT}`, type: "question", newTopic: true, subject: /^\[OA\] OA-1 补齐导出$/ },
  { commandType: "task.bot_consult", payload: { ...taskPayload, prompt: "看看" }, to: `bot:${BOT}`, type: "question", newTopic: true, subject: /^\[OA\] OA-1 补齐导出$/ },
  { commandType: "session.send_message", payload: { orcaBotId: BOT, botName: "Mimo", messageText: "你好", subject: "群话题" }, to: `bot:${BOT}`, type: "question", newTopic: true, subject: /^群话题$/ },
  { commandType: "bot.start_topic", payload: { orcaBotId: BOT, subject: "聊聊", body: "正文" }, to: `bot:${BOT}`, type: "question", newTopic: true, subject: /^聊聊$/ },
  { commandType: "task.bot_led_handoff", payload: { ...taskPayload, subject: "主责交接" }, to: `bot:${BOT}`, type: "handoff", newTopic: true, subject: /^主责交接$/ },
  { commandType: "bot_item.reply", payload: { botItemUid: "item-1", itemNumber: 7, orcaBotId: BOT, answerText: "同意", preferHandoff: true }, to: `bot:${BOT}`, type: "handoff", newTopic: false, subject: /^主人拍板：Item #7$/ },
  { commandType: "worker.send", payload: { dispatchId: "ctx_1", subject: "补充", message: "请改" }, to: "dispatch:ctx_1", type: "question", newTopic: false, subject: /^补充$/ },
];

const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

let dir = "";
let oa: FakeOa;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-bridge-sender-"));
  oa = new FakeOa(TASK_CONTEXT);
  await oa.start();
});
after(async () => {
  await oa.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const runScript = (name: string, cmd: Record<string, unknown>, env: Record<string, string | undefined>, routes = ROUTES) => runBridgeOnce(oa, path.join(dir, name), { id: name, ...cmd }, routes, env);

describe("后台进程（没有 Orca 会话 / 终端）发信", () => {
  for (const c of CASES) {
    it(`${c.commandType}：带自有署名送达，不再报 no_active_sender_terminal`, async () => {
      const { settled, sends } = await runScript(`bg-${c.commandType}`, c, backgroundEnv());
      assert.equal(settled.action, "complete", JSON.stringify(settled.body));
      assert.equal(sends.length, 1, "恰好发一封");
      const { args } = sends[0];
      assert.equal(argAfter(args, "--from"), BRIDGE_SENDER);
      assert.equal(argAfter(args, "--to"), c.to);
      assert.equal(argAfter(args, "--type"), c.type);
      assert.match(args.find((a) => a.startsWith("--subject="))!.slice("--subject=".length), c.subject);
      assert.equal(args.includes("--chat"), c.newTopic);
      if (c.newTopic) assert.equal(argAfter(args, "--chat"), "new", "每个任务独立新话题，绝不进 Home");
    });
  }

  it("单聊回执取自新话题里 Bot 的真实答复", async () => {
    const { settled, calls } = await runScript("bg-chat-result", { commandType: "session.send_message", payload: { orcaBotId: BOT, botName: "Mimo", messageText: "你好" } }, backgroundEnv());
    const text = JSON.stringify(settled.body);
    assert.match(text, /### 方案/);
    assert.match(text, new RegExp(TOPIC), "会话 id 取自回执的 to_handle");
    assert.ok(calls.some((c) => c.args.includes(`--id=orca_session_id:${TOPIC}`)), "回读的是这个新话题");
  });

  it("orca 拒绝时按失败回写真实原因，而不是整条命令行", async () => {
    const refused: FakeOrcaRoute[] = [{ prefix: "orchestration send", error: { code: "runtime_error", message: "There is no bot named bot-mimo" } }, ...ROUTES.slice(1)];
    const { settled } = await runScript("bg-refused", { commandType: "task.plan_requested", payload: taskPayload }, backgroundEnv(), refused);
    assert.equal(settled.action, "fail");
    assert.match(JSON.stringify(settled.body), /There is no bot named/);
    assert.doesNotMatch(JSON.stringify(settled.body), /Command failed/);
  });
});

describe("从 Orca 聊天 / 终端里手动启动的独立进程", () => {
  it("继承到的会话身份不会传给发信命令，仍以自有署名送达", async () => {
    const env = { ...backgroundEnv(), ORCA_AGENT_SESSION_ID: "someone-else", ORCA_TERMINAL_HANDLE: "term_someone", ORCA_PANE_KEY: "pane" };
    const { settled, sends } = await runScript("in-session", { commandType: "task.deliver_requested", payload: { ...taskPayload, title: "补齐导出" } }, env);
    assert.equal(settled.action, "complete", JSON.stringify(settled.body));
    assert.equal(sends[0].sessionEnv, null);
    assert.equal(sends[0].args.some((a) => /term_|someone/.test(a)), false, "不借用任何窗格的句柄");
  });

  it("只有以自有署名发信时才去掉身份；worker-start 等命令仍用继承到的协调者身份", () => {
    const env = { ORCA_AGENT_SESSION_ID: "s", Orca_Terminal_Handle: "t", ORCA_USER_DATA_PATH: "u", PATH: "p" };
    const send = orchestrationSendArgs({ to: "bot:x", type: "question", subject: "-s", bodyFile: "f" });
    assert.deepEqual(childEnvFor(send, env as never), { ORCA_USER_DATA_PATH: "u", PATH: "p" });
    assert.equal(childEnvFor(["orchestration", "worker-start"], env as never), env);
    assert.ok(send.includes("--subject=-s"), "以 - 开头的标题不会被当成选项");
  });
});

describe("等 Bot 答完", () => {
  const cmd = (over: Record<string, unknown> = {}) => ({ id: "c1", commandType: "session.send_message", hostKind: "local", payload: { orcaBotId: BOT, botName: "Mimo", messageText: "你好" }, ...over });
  const ok = (result: unknown) => ({ ok: true, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
  /** 依次返回 reads 里的会话快照，最后一份一直重复 */
  const scripted = (reads: unknown[]) => {
    const calls: string[][] = [];
    let i = 0;
    const exec = async (_bin: string, args: string[]) => {
      calls.push(args);
      if (args[1] === "send") return ok(SENT);
      if (args[1] === "read") return ok(reads[Math.min(i++, reads.length - 1)]);
      return ok({});
    };
    return { calls, exec };
  };

  it("working 时继续等，过程中的半截话不当成答复", async () => {
    const { exec, calls } = scripted([
      { state: "working", entries: [] },
      { state: "working", entries: [{ kind: "message", role: "assistant", text: "我先看看" }] },
      answered(REPLY),
    ]);
    const res = await executeClaimedCommand(cmd(), { orcaBin: "orca" }, { exec, pollDelayMs: 0 });
    assert.equal(res.replyText, REPLY);
    assert.equal(calls.filter((a) => a[1] === "read").length, 3);
    assert.equal(calls.some((a) => a[1] === "wait"), false, "agent wait 不认 orchestration send 的 id");
  });

  it("限时内没有答复：照实说明还没读到，不编造回复", async () => {
    const { exec } = scripted([{ state: "working", entries: [] }]);
    const res = await executeClaimedCommand(cmd(), { orcaBin: "orca" }, { exec, pollDelayMs: 0, replyTimeoutMs: 0 });
    assert.match(res.replyText, /暂未读取到新增文本回复/);
  });

  it("会话 id 写进检查点；重领时接着等原话题，不再开第二个", async () => {
    const first = scripted([answered(REPLY)]);
    const reports: Record<string, unknown>[] = [];
    await executeClaimedCommand(cmd(), { orcaBin: "orca" }, { exec: first.exec, pollDelayMs: 0, onProgress: async (b: Record<string, unknown>) => void reports.push(b) });
    const checkpoint = reports.find((r) => r.checkpoint)?.checkpoint;
    assert.deepEqual(checkpoint, { topicSessionId: TOPIC });
    const again = scripted([answered(REPLY)]);
    const res = await executeClaimedCommand(cmd({ checkpoint }), { orcaBin: "orca" }, { exec: again.exec, pollDelayMs: 0 });
    assert.equal(res.replyText, REPLY);
    assert.equal(again.calls.some((a) => a[1] === "send"), false);
  });

  it("回执兼容 --full 与旧版 CLI 两种形状", () => {
    assert.deepEqual(readSendReceipt(SENT), { orcaSessionId: TOPIC, requestId: null, messageId: "msg_1", reply: "" });
    assert.deepEqual(readSendReceipt({ orcaSessionId: "s1", requestId: "r1", reply: "好" }), { orcaSessionId: "s1", requestId: "r1", messageId: null, reply: "好" });
    assert.equal(readSendReceipt({ message: { to_handle: "dispatch:ctx_1" } }).orcaSessionId, null);
  });

  it("脚本里没有绕过统一入口的 orchestration send", () => {
    const src = fs.readFileSync(BRIDGE_SCRIPT, "utf8");
    assert.equal(src.match(/"orchestration",\s*"(send|reply|ask)"/g)?.length, 1);
  });
});
