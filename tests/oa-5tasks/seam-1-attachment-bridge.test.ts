// Seam 1（PRJ001-23）撤回规则的另一条读取路径（#19）：研发机器人经桥接节点拉取任务上下文和附件。
// 节点的配对、同步、领取指令和下载都走真实接口，假节点沿用 ../orca/v5-harness。
import "./setup-db";
import {
  addBotMember,
  callRoute,
  createGroupAs,
  createUser,
  enableOrcaAndPms,
  mustCreateTask,
  mustSucceed,
  RealtimeCapture,
  registerOwnerNode,
  runActionAs,
  seedProject,
  seedProjectBinding,
} from "../orca/v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { recallMessageAction } from "@/app/(app)/messages/actions";
import { GET as bridgeFileRoute } from "@/app/api/orca/bridge/tasks/[taskId]/attachments/[attachmentId]/route";
import { GET as bridgeContextRoute } from "@/app/api/orca/bridge/tasks/[taskId]/context/route";
import { POST as addRoute } from "@/app/api/pms/tasks/[taskId]/attachments/route";
import type { TaskAttachmentDTO } from "@/lib/pms/task-attachment-types";
import { PDF, sendChatFile, tempStorage } from "./files";
import { pending } from "./support";

const storage = tempStorage();
let realtime: RealtimeCapture;

before(async () => {
  realtime = await RealtimeCapture.start();
  await enableOrcaAndPms();
});

after(async () => {
  await realtime.close();
  storage.cleanup();
});

describe("#19 聊天消息撤回后，研发机器人也拿不到任务里引用的文件", () => {
  it("撤回前节点能下载；撤回后下载被拒绝，任务上下文里也不再列出", pending("#19 撤回校验"), async () => {
    const owner = await createUser("节点所有者");
    const sender = await createUser("发文件的人");
    const node = await registerOwnerNode(owner);
    const project = await seedProject(owner, []);
    await seedProjectBinding(project, node);
    mustSucceed(await addBotMember(owner, project.id, node.bots.mimo.id), "把 Bot 拉进项目");
    const task = await mustCreateTask(owner, project.id, { title: "按附件实现", assigneeId: node.bots.mimo.virtualUserId });

    const group = mustSucceed(await createGroupAs(owner, "需求沟通", [sender]), "建群").conversationId;
    const chat = await sendChatFile(group, sender.id, "报价底线.pdf", PDF);
    const added = await callRoute<{ attachments: TaskAttachmentDTO[] }>(owner, addRoute, { url: `/api/pms/tasks/${task.id}/attachments`, params: { taskId: task.id }, body: { imItems: [chat] } });
    assert.equal(added.status, 201, added.text);
    const [attachment] = added.body.attachments;

    const command = await node.bridge.nextTaskCommand(task.id, "task.plan_requested");
    const headers = { Authorization: `Bearer ${node.bridge.token}` };
    const download = () =>
      callRoute(null, bridgeFileRoute, { url: `/api/orca/bridge/tasks/${task.id}/attachments/${attachment.id}?commandId=${command.id}`, params: { taskId: task.id, attachmentId: attachment.id }, headers });
    const context = () => callRoute(null, bridgeContextRoute, { url: `/api/orca/bridge/tasks/${task.id}/context?commandId=${command.id}`, params: { taskId: task.id }, headers });

    assert.equal((await download()).status, 200, "撤回前能下载");
    assert.ok((await context()).text.includes("报价底线.pdf"), "撤回前上下文里有这个文件");
    mustSucceed(await runActionAs(sender, () => recallMessageAction(chat.messageId)), "撤回");

    const refused = await download();
    assert.equal(refused.status, 410, refused.text);
    assert.ok(!refused.text.includes("%PDF"));
    const after = await context();
    assert.equal(after.status, 200, after.text);
    assert.ok(!after.text.includes("报价底线.pdf"));
  });
});
