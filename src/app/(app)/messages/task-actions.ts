"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { resolveRefs } from "@/lib/im/refs";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import {
  createTaskFromMessage as createTaskFromMessageCore,
  listWritableProjects,
  queueTaskChanged,
  resolveTaskSources,
  sendTaskCard,
  setTaskStatusFromCard,
} from "@/lib/im/task-cards";
import { canViewTask } from "@/lib/pms/task-access";
import { runTaskCreateWithOrcaTakeover } from "@/lib/orca/task-takeover";
import type { OrcaCreateDispatchConfig } from "@/lib/orca/task-takeover-shared";
import { attachStagedTaskMedia, finalizeStagedTaskMedia } from "@/lib/pms/task-staged-media";
import { stagedTaskUploadsSchema } from "@/lib/pms/task-staged-media-shared";

const id = z.string().min(1).max(64);
const STATUSES = ["TODO", "IN_PROGRESS", "REVIEW", "DONE"] as const;

function revalidateTasks() {
  revalidatePath("/pms", "layout");
}

const createSchema = z.object({
  conversationId: id,
  messageId: id.nullish(),
  threadRootId: id.nullish(),
  title: z.string().trim().min(1, "请填写任务标题").max(200, "任务标题不能超过 200 字"),
  description: z.string().max(50000, "任务描述不能超过 50000 字").nullish(),
  assigneeId: id.nullish(),
  collaboratorIds: z.array(id).max(50, "协作人不能超过 50 位").optional(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).optional(),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "截止日期格式不正确")
    .nullish(),
  projectId: id.nullish(),
  sourceVisible: z.boolean().optional(),
  sendCard: z.boolean().optional(),
  clientMsgId: z.string().min(1).max(64).optional(),
  docIds: z.array(id).max(50).optional(),
  imItems: z
    .array(
      z.object({
        attachmentId: id,
        conversationId: id,
        messageId: id.nullish(),
      }),
    )
    .max(50)
    .optional(),
  /**
   * 提交前已上传的本地附件 / 内联图片暂存令牌（云文档与聊天文件仍走 docIds / imItems）。这里只解析结构，令牌一律原样交给
   * 与 pms createTask 同一个入口 attachStagedTaskMedia 逐个判定（格式不合法与伪造 / 他人 / 已消费令牌同形 404）
   */
  stagedMedia: stagedTaskUploadsSchema.optional(),
});

/**
 * 消息 / 会话一键转任务：校验会话成员身份与消息未撤回 → 建任务（记录来源会话与消息）→ 按需向原会话或原话题发送交互式任务卡片。
 * 不关联项目即独立任务 TSK-*，选项目即项目任务。
 */
export async function createTaskFromMessage(input: z.input<typeof createSchema>, opts: { orcaDispatch?: OrcaCreateDispatchConfig } = {}) {
  return runAction("pms:view", async (user) => {
    const { stagedMedia, ...v } = parseInput(createSchema, input);
    const consumed: string[] = [];
    // 来源消息资料、暂存附件 / 内联图片与任务同一事务挂接，之后才入队 Orca 首轮接手指令
    const { value: res, takeover } = await runTaskCreateWithOrcaTakeover(
      db,
      user,
      async (tx) => {
        const created = await createTaskFromMessageCore(tx, user, v);
        consumed.push(...(await attachStagedTaskMedia(tx, user, created.taskId, stagedMedia)).consumed);
        return created;
      },
      { dispatch: opts.orcaDispatch },
    );
    await finalizeStagedTaskMedia(consumed);
    await queueTaskChanged(db, [res.taskId]);
    revalidateTasks();
    return { taskId: res.taskId, code: res.code, href: res.href, projectId: res.projectId, cardMessageId: res.card?.id ?? null, takeover };
  });
}

const cardSchema = z.object({ conversationId: id, taskId: id, threadRootId: id.nullish(), clientMsgId: z.string().min(1).max(64).optional() });

/** 会话直发任务卡片（把已有任务发到会话 / 话题里） */
export async function sendTaskCardAction(input: z.input<typeof cardSchema>) {
  return runAction("pms:view", async (user) => {
    const v = parseInput(cardSchema, input);
    const dto = await db.$transaction((tx) => sendTaskCard(tx, user, v));
    return { messageId: dto.id };
  });
}

const shareSchema = z.object({
  conversationId: id.optional(),
  targetUserId: id.optional(),
  taskId: id,
  note: z.string().max(1000, "附言不能超过 1000 字").optional(),
});

/** 从任务详情「分享到会话」：发到已有会话或与某位同事的单聊；附言单独一条文本，任务本身以交互卡片发送 */
export async function shareTaskToChatAction(input: z.input<typeof shareSchema>) {
  return runAction("pms:view", async (user) => {
    const v = parseInput(shareSchema, input);
    if (!v.conversationId && !v.targetUserId) throw new Error("请选择要分享的会话或成员");
    if (!(await canViewTask(db, user, v.taskId))) throw new Error("你无权分享该任务");
    return db.$transaction(async (tx) => {
      const conversationId = v.conversationId ?? (await getOrCreateDirect(tx, user.id, v.targetUserId!)).id;
      const note = v.note?.trim();
      if (note) {
        const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        await sendTextMessage(tx, { conversationId, senderId: user.id, content: buildPlainTiptapDoc(note), clientMsgId: `task-share-${stamp}` });
      }
      const dto = await sendTaskCard(tx, user, { conversationId, taskId: v.taskId });
      return { conversationId, messageId: dto.id };
    });
  });
}

const statusSchema = z.object({ taskId: id, status: z.enum(STATUSES) });

/** 任务卡片上的「开始处理 / 标记完成」：改状态后向任务受众与贴过卡片的会话成员广播 ref.changed，返回按本人权限的最新卡片数据 */
export async function setTaskStatusFromCardAction(input: z.input<typeof statusSchema>) {
  return runAction("pms:view", async (user) => {
    const v = parseInput(statusSchema, input);
    await db.$transaction((tx) => setTaskStatusFromCard(tx, user, v));
    await queueTaskChanged(db, [v.taskId]);
    revalidateTasks();
    const [preview] = await resolveRefs(user, [{ type: "task", id: v.taskId }]);
    return { preview };
  });
}

/** 转任务对话框的「所属项目」下拉：当前用户可以在其中建任务的项目 */
export async function listTaskProjectsAction() {
  return runAction("pms:view", async (user) => listWritableProjects(db, user));
}

const sourcesSchema = z.array(id).max(200);

/** 任务表格「消息来源」列与任务详情：按查看者解析来源对话（会话成员才拿到会话名与发送人） */
export async function resolveTaskSourcesAction(taskIds: string[]) {
  return runAction("pms:view", async (user) => resolveTaskSources(db, user, parseInput(sourcesSchema, taskIds)));
}

/** 任务在别处被改动（如交付物提交 / 撤回）后，通知任务卡片与任务表格刷新；只对看得到该任务的人生效 */
export async function touchTaskAction(taskId: string) {
  return runAction("pms:view", async (user) => {
    const tid = parseInput(id, taskId);
    if (!(await canViewTask(db, user, tid))) throw new Error("任务不存在");
    await queueTaskChanged(db, [tid]);
    revalidateTasks();
  });
}
