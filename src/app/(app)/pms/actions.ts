"use server";

import { cascadeIntroducerLeftProject } from "@/lib/orca/bot-member-cascade";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { audit, notify } from "@/lib/services/notify";
import { PROJECT_STATUS } from "@/lib/labels";
import { parseInput, pickProvided } from "@/lib/crm/validate";
import { assertManageProject, assertViewProject } from "@/lib/pms/access";
import { assertOwnerInScope } from "@/lib/auth/scope-guard";
import { PROJECT_MEMBER_ROLE, TASK_TYPE_COLORS } from "@/lib/pms/utils";
import { createProjectSpace, syncProjectSpaceMember } from "@/lib/pms/space";
import * as pmsService from "@/lib/pms/service";
import { taskAudienceIds } from "@/lib/pms/task-access";
import { PMS_TASK_TABLE } from "@/lib/pms/task-project";
import { purgeRowDeliverables } from "@/lib/base/server/deliverables";
import { collectTaskUploadPaths, purgeTaskUploadFiles } from "@/lib/pms/task-attachments";
import { captureTaskChanged, queueTaskChanged } from "@/lib/im/task-cards";
import { maybeAutoTriggerOrcaForTask } from "@/lib/orca/task-loop";
import { runTaskCreateWithOrcaTakeover, runTaskWriteWithOrcaTakeover } from "@/lib/orca/task-takeover";
import type { OrcaCreateDispatchConfig } from "@/lib/orca/task-takeover-shared";
import { attachStagedTaskMedia, finalizeStagedTaskMedia } from "@/lib/pms/task-staged-media";
import type { StagedTaskMediaInput } from "@/lib/pms/task-staged-media-shared";

const ROLES = ["owner", "member", "viewer"] as const;

function revalidatePms() {
  revalidatePath("/pms", "layout");
}

// ───────────── 项目 ─────────────

const projectFields = pmsService.projectFields;

export type ProjectInput = pmsService.ProjectInput;

export async function createProject(input: ProjectInput) {
  return runAction("pms:write", async (user) => {
    const project = await db.$transaction((tx) => pmsService.createProject(tx, user, input));
    revalidatePms();
    return { id: project.id };
  });
}

export async function updateProject(id: string, input: Partial<z.input<typeof projectFields>>) {
  return runAction("pms:view", async (user) => {
    await assertManageProject(user, id);
    const data = parseInput(projectFields.partial(), input);
    const patch = pickProvided(data, input);
    const before = await db.project.findUnique({ where: { id } });
    if (!before) throw new Error("项目不存在");
    if (patch.ownerId && patch.ownerId !== before.ownerId) {
      await assertOwnerInScope(db, user, "pms", patch.ownerId);
      const ownerTarget = await db.user.findUnique({ where: { id: patch.ownerId }, select: { isBot: true, active: true } });
      if (!ownerTarget || !ownerTarget.active || ownerTarget.isBot) throw new Error("用户不存在或已停用");
    }
    const start = patch.startDate !== undefined ? patch.startDate : before.startDate;
    const end = patch.endDate !== undefined ? patch.endDate : before.endDate;
    if (start && end && start > end) throw new Error("结束日期不能早于开始日期");
    await db.$transaction(async (tx) => {
      await tx.project.update({ where: { id }, data: patch });
      // 项目文档空间的名称和图标跟随项目
      if (before.spaceId && ((patch.name && patch.name !== before.name) || (patch.icon && patch.icon !== before.icon))) {
        await tx.space.update({ where: { id: before.spaceId }, data: { name: patch.name ?? before.name, icon: patch.icon ?? before.icon } });
      }
      if (patch.ownerId && patch.ownerId !== before.ownerId) {
        await tx.projectMember.upsert({
          where: { projectId_userId: { projectId: id, userId: patch.ownerId } },
          create: { projectId: id, userId: patch.ownerId, role: "owner" },
          update: { role: "owner" },
        });
        await tx.projectMember.updateMany({ where: { projectId: id, userId: before.ownerId }, data: { role: "member" } });
        await syncProjectSpaceMember(tx, id, patch.ownerId, "owner");
        await syncProjectSpaceMember(tx, id, before.ownerId, "member");
        await notify(tx, {
          userIds: [patch.ownerId],
          actorId: user.id,
          type: "task",
          title: `${user.name} 将项目「${before.name}」的负责人设为你`,
          link: `/pms/projects/${id}`,
        });
      }
      const detail = patch.status ? `状态变更为「${PROJECT_STATUS[patch.status].label}」` : `更新了 ${Object.keys(patch).join("、")}`;
      await audit(tx, { entityType: "project", entityId: id, action: "updated", detail, userId: user.id });
    });
    revalidatePms();
  });
}

export async function deleteProject(id: string) {
  return runAction("pms:manage", async (user) => {
    const p = await db.project.findUnique({ where: { id } });
    if (!p) throw new Error("项目不存在");
    await assertViewProject(user, id);
    const uploadPaths = await db.$transaction(async (tx) => {
      const taskIds = (await tx.task.findMany({ where: { projectId: id }, select: { id: true } })).map((t) => t.id);
      const paths = await collectTaskUploadPaths(tx, taskIds);
      await tx.comment.deleteMany({ where: { targetType: "task", targetId: { in: taskIds } } });
      await tx.project.delete({ where: { id } });
      await audit(tx, { entityType: "project", entityId: id, action: "deleted", detail: p.name, userId: user.id });
      // 项目下的任务随项目级联删除，它们的交付物版本与文件一并清除
      await purgeRowDeliverables(tx, PMS_TASK_TABLE, taskIds);
      return paths;
    });
    await purgeTaskUploadFiles(uploadPaths);
    revalidatePms();
  });
}

/** 为还没有文档空间的项目创建项目文档空间 */
export async function createProjectDocSpace(projectId: string) {
  return runAction("pms:view", async (user) => {
    await assertManageProject(user, projectId);
    const spaceId = await db.$transaction(async (tx) => {
      const p = await tx.project.findUnique({ where: { id: projectId } });
      if (!p) throw new Error("项目不存在");
      if (p.spaceId) throw new Error("项目已有文档空间");
      return createProjectSpace(tx, p, { actorId: user.id, legacyDocId: p.documentId, createOverview: true });
    });
    revalidatePms();
    return { spaceId };
  });
}

// ───────────── 成员 ─────────────

export async function addProjectMember(projectId: string, userId: string, role: string) {
  return runAction("pms:view", async (user) => {
    await assertManageProject(user, projectId);
    const r = parseInput(z.enum(ROLES, { error: "角色不正确" }), role);
    const target = await db.user.findUnique({ where: { id: userId } });
    if (!target || !target.active || target.isBot) throw new Error("用户不存在或已停用");
    const project = await db.project.findUniqueOrThrow({ where: { id: projectId } });
    await db.$transaction(async (tx) => {
      await tx.projectMember.upsert({
        where: { projectId_userId: { projectId, userId } },
        create: { projectId, userId, role: r },
        update: { role: r },
      });
      await syncProjectSpaceMember(tx, projectId, userId, r);
      await notify(tx, { userIds: [userId], actorId: user.id, type: "task", title: `${user.name} 邀请你加入项目「${project.name}」`, link: `/pms/projects/${projectId}` });
      await audit(tx, { entityType: "project", entityId: projectId, action: "member_added", detail: `${target.name}（${PROJECT_MEMBER_ROLE[r]}）`, userId: user.id });
    });
    revalidatePms();
  });
}

export async function updateProjectMember(memberId: string, role: string) {
  return runAction("pms:view", async (user) => {
    const m = await db.projectMember.findUnique({ where: { id: memberId }, include: { project: true } });
    if (!m) throw new Error("成员不存在");
    await assertManageProject(user, m.projectId);
    const r = parseInput(z.enum(ROLES), role);
    if (m.userId === m.project.ownerId && r !== "owner") throw new Error("项目负责人的角色不能修改，请先更换负责人");
    await db.$transaction(async (tx) => {
      await tx.projectMember.update({ where: { id: memberId }, data: { role: r } });
      await syncProjectSpaceMember(tx, m.projectId, m.userId, r);
    });
    revalidatePms();
  });
}

export async function removeProjectMember(memberId: string) {
  return runAction("pms:view", async (user) => {
    const m = await db.projectMember.findUnique({ where: { id: memberId }, include: { project: true, user: true } });
    if (!m) throw new Error("成员不存在");
    await assertManageProject(user, m.projectId);
    if (m.userId === m.project.ownerId) throw new Error("不能移除项目负责人");
    await db.$transaction(async (tx) => {
      await tx.projectMember.delete({ where: { id: memberId } });
      await syncProjectSpaceMember(tx, m.projectId, m.userId, null);
      await audit(tx, { entityType: "project", entityId: m.projectId, action: "member_removed", detail: m.user.name, userId: user.id });
    });
    // v5 #7：引入人离开项目，他拉进来的 Orca Bot 跟着退出（任务改回未分配、运行停止、通知项目管理者）
    await cascadeIntroducerLeftProject(db, { projectId: m.projectId, userId: m.userId, actorId: user.id });
    revalidatePms();
  });
}

// ───────────── 里程碑 ─────────────

export type MilestoneInput = pmsService.MilestoneInput;

export async function createMilestone(projectId: string, input: MilestoneInput) {
  return runAction("pms:view", async (user) => {
    await db.$transaction((tx) => pmsService.createMilestone(tx, user, projectId, input));
    revalidatePms();
  });
}

export async function updateMilestone(id: string, input: Partial<MilestoneInput>) {
  return runAction("pms:view", async (user) => {
    await db.$transaction((tx) => pmsService.updateMilestone(tx, user, id, input));
    revalidatePms();
  });
}

export async function deleteMilestone(id: string) {
  return runAction("pms:view", async (user) => {
    const m = await db.milestone.findUnique({ where: { id } });
    if (!m) throw new Error("里程碑不存在");
    await assertManageProject(user, m.projectId);
    await db.milestone.delete({ where: { id } });
    revalidatePms();
  });
}

// ───────────── 任务 ─────────────

export type TaskInput = pmsService.TaskInput;

/**
 * 新建任务：projectId 为空即独立任务（有父任务时项目跟随父任务）。
 * media 为提交前已上传的暂存附件 / 内联图片令牌与要关联的云文档、聊天文件：与任务同一事务挂接，之后才入队 Orca 首轮接手指令。
 */
export async function createTask(projectId: string | null, input: TaskInput, opts: { orcaDispatch?: OrcaCreateDispatchConfig; media?: StagedTaskMediaInput } = {}) {
  return runAction("pms:view", async (user) => {
    const consumed: string[] = [];
    const { value: task, takeover } = await runTaskCreateWithOrcaTakeover(
      db,
      user,
      async (tx) => {
        const created = await pmsService.createTask(tx, user, projectId, input);
        consumed.push(...(await attachStagedTaskMedia(tx, user, created.id, opts.media)).consumed);
        return created;
      },
      { dispatch: opts.orcaDispatch },
    );
    await finalizeStagedTaskMedia(consumed);
    await queueTaskChanged(db, [task.id]);
    revalidatePms();
    return { id: task.id, projectId: task.projectId, takeover };
  });
}

export async function updateTask(id: string, input: TaskInput) {
  return runAction("pms:view", async (user) => {
    // 改动前的受众也要收到刷新（换负责人 / 协作人、关闭来源会话可见后，原来能看到的人的卡片随之变为无权限）
    const before = await taskAudienceIds(db, id);
    const { orcaTakeover } = await runTaskWriteWithOrcaTakeover(db, user, () => db.$transaction((tx) => pmsService.updateTask(tx, user, id, input)));
    if (input.status === "TODO") {
      await maybeAutoTriggerOrcaForTask(db, user, id).catch(() => {});
    }
    await queueTaskChanged(db, [id], before);
    revalidatePms();
    return { orcaTakeover };
  });
}

export async function moveTask(id: string, status: pmsService.TaskStatus, sortOrder: number) {
  return runAction("pms:view", async (user) => {
    await db.$transaction((tx) => pmsService.moveTask(tx, user, id, status, sortOrder));
    if (status === "TODO") {
      await maybeAutoTriggerOrcaForTask(db, user, id).catch(() => {});
    }
    await queueTaskChanged(db, [id]);
    revalidatePms();
  });
}

export async function deleteTask(id: string) {
  return runAction("pms:view", async (user) => {
    const flush = await captureTaskChanged(db, [id]);
    const r = await db.$transaction((tx) => pmsService.deleteTask(tx, user, id));
    flush();
    revalidatePms();
    return r;
  });
}

/** 把任务（连同子任务）移入项目或移出为独立任务：重新编号（TSK-* ↔ PRJ*-*），里程碑与类型清空 */
export async function moveTaskToProject(id: string, projectId: string | null) {
  return runAction("pms:view", async (user) => {
    const before = await taskAudienceIds(db, id);
    const { after } = await pmsService.withPmsDenialAudit(user, () => db.$transaction((tx) => pmsService.moveTaskToProject(tx, user, id, projectId || null)));
    await queueTaskChanged(db, [id], before);
    revalidatePms();
    return { projectId: after.projectId };
  });
}

// ───────────── 任务类型 ─────────────

const taskTypeSchema = z.object({
  name: z.string().trim().min(1, "请填写类型名称").max(20, "类型名称不能超过 20 个字"),
  color: z.enum(TASK_TYPE_COLORS.map((c) => c.value) as [string, ...string[]], { error: "颜色不正确" }),
});

async function assertTypeNameFree(projectId: string, name: string, exceptId?: string) {
  const dup = await db.taskType.findUnique({ where: { projectId_name: { projectId, name } } });
  if (dup && dup.id !== exceptId) throw new Error(`已存在名为「${name}」的任务类型`);
}

export async function createTaskType(projectId: string, input: z.input<typeof taskTypeSchema>) {
  return runAction("pms:view", async (user) => {
    await assertManageProject(user, projectId);
    const data = parseInput(taskTypeSchema, input);
    await assertTypeNameFree(projectId, data.name);
    const last = await db.taskType.aggregate({ where: { projectId }, _max: { sortOrder: true } });
    const t = await db.taskType.create({ data: { ...data, projectId, sortOrder: (last._max.sortOrder ?? -1) + 1 } });
    revalidatePms();
    return { id: t.id };
  });
}

export async function updateTaskType(id: string, input: Partial<z.input<typeof taskTypeSchema>>) {
  return runAction("pms:view", async (user) => {
    const t = await db.taskType.findUnique({ where: { id } });
    if (!t) throw new Error("任务类型不存在");
    await assertManageProject(user, t.projectId);
    const data = parseInput(taskTypeSchema.partial(), input);
    const patch = pickProvided(data, input);
    if (patch.name && patch.name !== t.name) await assertTypeNameFree(t.projectId, patch.name, id);
    await db.taskType.update({ where: { id }, data: patch });
    revalidatePms();
  });
}

/** 删除类型：使用该类型的任务变为「未分类」 */
export async function deleteTaskType(id: string) {
  return runAction("pms:view", async (user) => {
    const t = await db.taskType.findUnique({ where: { id } });
    if (!t) throw new Error("任务类型不存在");
    await assertManageProject(user, t.projectId);
    await db.taskType.delete({ where: { id } });
    revalidatePms();
  });
}

// ───────────── 工时 ─────────────

export async function addTimeLog(taskId: string, input: pmsService.TimeLogInput) {
  return runAction("pms:view", async (user) => {
    await db.$transaction((tx) => pmsService.addTimeLog(tx, user, taskId, input));
    revalidatePms();
  });
}

export async function deleteTimeLog(id: string) {
  return runAction("pms:view", async (user) => {
    await pmsService.deleteTimeLog(db, user, id);
    revalidatePms();
  });
}

// ───────────── 评论 ─────────────

export async function addTaskComment(taskId: string, content: string) {
  return runAction("pms:view", async (user) => {
    await db.$transaction((tx) => pmsService.addTaskComment(tx, user, taskId, content));
    revalidatePms();
  });
}

export async function deleteTaskComment(id: string) {
  return runAction("pms:view", async (user) => {
    await pmsService.deleteTaskComment(db, user, id);
    revalidatePms();
  });
}
