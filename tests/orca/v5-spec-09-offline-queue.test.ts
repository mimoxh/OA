// OA × Orca v5 #9「节点离线排队与 24 小时通知」：
// 节点离线时 Bot 单聊显示离线；发消息 / 接手请求进入排队（不报错），节点重新上线后假 Bridge 按原顺序领取；
// 新接口 notifyStaleOfflineCommands(client, now)（Orca 指令模块 src/lib/orca/commands.ts）：排队超过 24 小时仍未领取的指令给设置人发一条通知，返回发出的通知数；
// now 作为参数传入（不改全局时钟）：入队 + 23h59m 返回 0，入队 + 24h01m 返回 1 且设置人收到通知，重复调用不重复通知。
// 入队时刻不读库：取发送前后的 t0 / t1，23h59m 用 t1 + 23h59m（必然不足 24 小时），24h01m 用 t0 + 24h01m（必然超过 24 小时）。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  callRoute,
  conversationOf,
  createUser,
  enableOrcaAndPms,
  homeSessionId,
  markNodeOffline,
  mustCreateTask,
  notificationsOf,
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
import { db, type DbClient } from "@/lib/db";
import * as orcaCommands from "@/lib/orca/commands";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { resolveMessagesRedirect } from "@/lib/im/messages-nav";
import { POST as sessionReplyRoute } from "@/app/api/orca/sessions/[id]/reply/route";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type NotifyStale = (client: DbClient, now: Date) => Promise<number>;

/** 约定的新接口；尚未实现时以断言失败（功能缺失）呈现，而不是导入错误 */
function notifyStaleOfflineCommands(): NotifyStale {
  const fn = (orcaCommands as unknown as Record<string, unknown>).notifyStaleOfflineCommands;
  assert.equal(typeof fn, "function", "Orca 指令模块应导出 notifyStaleOfflineCommands(client, now)");
  return fn as NotifyStale;
}

let rt: RealtimeCapture;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
});

after(async () => {
  await rt.close();
});

async function sendToHome(user: V5User, node: OwnerNode, text: string) {
  const home = await homeSessionId(user, node.bots.mimo.id);
  return callRoute(user, sessionReplyRoute, { url: `/api/orca/sessions/${home}/reply`, params: { id: home }, body: { message: text } });
}

// 放在最前：本组只依赖自己 before 里入队的那一条指令（其余用例都会把自己的指令领走）
describe("#9 排队超过 24 小时仍未领取：通知设置人（notifyStaleOfflineCommands）", () => {
  let owner: V5User;
  let node: OwnerNode;
  let t0: Date;
  let t1: Date;

  before(async () => {
    owner = await createUser("离线通知所有者");
    node = await registerOwnerNode(owner);
    await markNodeOffline(node);
    t0 = new Date();
    const queued = await sendToHome(owner, node, "离线期间的消息");
    t1 = new Date();
    assert.equal(queued.status, 200, queued.text);
  });

  it("now = 入队 + 23h59m：返回 0，设置人没有新通知", { todo: "#9 24 小时离线通知" }, async () => {
    const notify = notifyStaleOfflineCommands();
    const before = (await notificationsOf(owner)).length;
    assert.equal(await notify(db, new Date(t1.getTime() + 23 * HOUR + 59 * MINUTE)), 0);
    assert.equal((await notificationsOf(owner)).length, before);
  });

  it("now = 入队 + 24h01m：返回 1，设置人收到一条通知，推送只给设置人", { todo: "#9 24 小时离线通知" }, async () => {
    const notify = notifyStaleOfflineCommands();
    const before = (await notificationsOf(owner)).length;
    rt.drain();
    assert.equal(await notify(db, new Date(t0.getTime() + 24 * HOUR + MINUTE)), 1);
    assert.equal((await notificationsOf(owner)).length, before + 1);
    await rt.settle();
    for (const id of recipientsOf(rt.drain())) assert.equal(id, owner.id, "通知推送只给设置人");
  });

  it("重复调用不重复通知", { todo: "#9 24 小时离线通知" }, async () => {
    const notify = notifyStaleOfflineCommands();
    const now = new Date(t0.getTime() + 24 * HOUR + MINUTE);
    await notify(db, now);
    const before = (await notificationsOf(owner)).length;
    assert.equal(await notify(db, new Date(now.getTime() + MINUTE)), 0);
    assert.equal((await notificationsOf(owner)).length, before);
  });
});

describe("#9 节点离线时 Bot 单聊显示离线", () => {
  it("单聊会话与通讯录都显示离线；节点重新上线（假 Bridge 领取指令）后恢复在线", async () => {
    const owner = await createUser("单聊所有者");
    const node = await registerOwnerNode(owner);
    const resolved = await resolveMessagesRedirect(db, await actorOf(owner), { orcaBot: node.bots.mimo.id });
    assert.ok(resolved);
    await markNodeOffline(node);
    const offline = await conversationOf(owner, resolved.conversationId);
    assert.equal(offline.status, 200, offline.text);
    assert.equal(offline.body.conversation.orca?.online, false);
    const contacts = await loadContactsOrcaBots(db, await actorOf(owner));
    assert.equal(contacts.find((c) => c.botId === node.bots.mimo.id)?.online, false);
    await node.bridge.claim();
    const online = await conversationOf(owner, resolved.conversationId);
    assert.equal(online.body.conversation.orca?.online, true);
  });
});

describe("#9 离线期间的消息排队，上线后按序领取", () => {
  it("离线时连发两条消息都不报错；节点重新上线后假 Bridge 按原顺序领取到两条指令", async () => {
    const owner = await createUser("排队所有者");
    const node = await registerOwnerNode(owner);
    await markNodeOffline(node);
    for (const text of ["离线第一条", "离线第二条"]) {
      const res = await sendToHome(owner, node, text);
      assert.equal(res.status, 200, res.text);
    }
    const claimed = await node.bridge.claim();
    assert.deepEqual(
      claimed.filter((c) => c.commandType === "session.send_message").map((c) => c.payload.instruction),
      ["离线第一条", "离线第二条"],
    );
  });
});

describe("#9 离线期间的接手请求排队", () => {
  it("离线时把 Bot 设为负责人：接手请求排队（不报错），上线后假 Bridge 在先前的消息之后领取到规划指令", { todo: "#9 离线排队接手" }, async () => {
    const owner = await createUser("接手所有者");
    const manager = await createUser("项目管理者");
    const node = await registerOwnerNode(owner);
    const project = await seedProject(manager, [{ user: owner, role: "owner" }]);
    await seedProjectBinding(project, node);
    const added = await addBotMember(owner, project.id, node.bots.mimo.id);
    assert.equal(added.status, 200, added.text);
    await markNodeOffline(node);
    const message = await sendToHome(owner, node, "离线时先发的消息");
    assert.equal(message.status, 200, message.text);
    const task = await mustCreateTask(owner, project.id, { title: "离线接手", assigneeId: node.bots.mimo.virtualUserId });
    assert.equal(task.takeover[0]?.status, "dispatched", `接手请求应排队，实际 ${task.takeover[0]?.status}/${task.takeover[0]?.reason ?? ""}`);
    const claimed = await node.bridge.claim();
    assert.deepEqual(
      claimed.map((c) => c.commandType),
      ["session.send_message", "task.plan_requested"],
    );
    assert.equal(claimed[1].taskId, task.id);
  });
});
