// 原始 orcaSessionId 只在一台机器内唯一：两台机器同步出相同的原始 id 时，按它找 Bot 会话只能命中该 Bot 自己机器上的那一行。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  createUser,
  enableOrcaAndPms,
  mustCreateTask,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { handleSessionOrItemCommandFail } from "@/lib/orca/session-chat";
import { listOrcaLinksForTask } from "@/lib/orca/v3/task-links";

let owner: V5User;
let other: V5User;
let node: OwnerNode;
let otherNode: OwnerNode;
let ownChat: { id: string; orcaSessionId: string };
let otherChat: { id: string; orcaSessionId: string };
let realtime: RealtimeCapture;

before(async () => {
  realtime = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("会话来源所有者");
  other = await createUser("另一台机器所有者");
  node = await registerOwnerNode(owner);
  otherNode = await registerOwnerNode(other);
  const homeChat = (botId: string) => db.orcaSession.findFirstOrThrow({ where: { botId, isHomeChat: true }, select: { id: true, orcaSessionId: true } });
  ownChat = await homeChat(node.bots.mimo.id);
  otherChat = await homeChat(otherNode.bots.mimo.id);
  assert.equal(ownChat.orcaSessionId, otherChat.orcaSessionId, "前提：两台机器的主会话原始 id 相同");
  // 另一台机器的同 id 会话更新，按「最近活动」取首行时会先命中它
  await db.orcaSession.update({ where: { id: otherChat.id }, data: { lastActivityAt: new Date(Date.now() + 60_000) } });
});

after(async () => {
  await realtime.close();
  await db.$disconnect();
});

describe("按原始 orcaSessionId 找 Bot 会话", () => {
  it("拍板回复送达失败只通知该 Bot 的可见者，不推给另一台机器上同 id 会话的所有者", async () => {
    // 两行都按各自创建顺序存在；逐个方向验证，排除「恰好先命中自己」
    for (const [bot, expected, unexpected] of [
      [node.bots.mimo, owner, other],
      [otherNode.bots.mimo, other, owner],
    ] as const) {
      realtime.drain();
      await handleSessionOrItemCommandFail(
        db,
        { id: "cmd-session-source", commandType: "bot_item.reply", sessionId: null, payloadJson: JSON.stringify({ botId: bot.id, botItemUid: "item-x", chatOrcaSessionId: ownChat.orcaSessionId }) },
        "bridge offline",
      );
      await realtime.settle();
      const recipients = recipientsOf(realtime.drain().filter((p) => p.event.type === "orca.session.updated"));
      assert.equal(recipients.has(expected.id), true, "Bot 所有者收到失败通知");
      assert.equal(recipients.has(unexpected.id), false, "另一台机器的所有者收不到");
    }
  });

  it("任务关联里的 Bot 主会话指向该 Bot 自己机器上的会话", async () => {
    const project = await seedProject(owner, [{ user: owner, role: "owner" }]);
    await seedProjectBinding(project, node);
    await addBotMember(owner, project.id, node.bots.mimo.id);
    const { id: taskId } = await mustCreateTask(owner, project.id, { title: "会话来源任务", assigneeId: node.bots.mimo.virtualUserId });
    await db.taskOrcaRun.update({ where: { taskId }, data: { botChatOrcaId: ownChat.orcaSessionId, sourceSessionId: null } });
    const links = await listOrcaLinksForTask(db, await actorOf(owner), taskId);
    assert.equal(links.find((l) => l.source === "run")?.sessionId, ownChat.id);
  });
});
