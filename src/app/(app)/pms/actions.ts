"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { nextCode } from "@/lib/sequence";
import { audit, notify } from "@/lib/services/notify";
import { MILESTONE_STATUS, PROJECT_STATUS } from "@/lib/labels";
import { parseDateInput } from "@/lib/format";
import { parseInput, pickProvided } from "@/lib/crm/validate";
import { assertEditTasks, assertManageProject, assertViewProject } from "@/lib/pms/access";
import { assertOwnerInScope } from "@/lib/auth/scope-guard";
import { DEFAULT_TASK_TYPES, PROJECT_MEMBER_ROLE, TASK_TYPE_COLORS } from "@/lib/pms/utils";
import { createProjectSpace, syncProjectSpaceMember } from "@/lib/pms/space";
import * as pmsService from "@/lib/pms/service";

const optStr = (max = 500) =>
  z
    .string()
    .trim()
    .max(max, `内容不能超过 ${max} 个字符`)
    .nullish()
    .transform((v) => (v ? v : null));
const optDate = z
  .string()
  .nullish()
  .transform((v) => parseDateInput(v ?? null));

const PROJECT_STATUSES = ["PLANNING", "ACTIVE", "ON_HOLD", "COMPLETED", "CANCELLED"] as const;
const ROLES = ["owner", "member", "viewer"] as const;

function revalidatePms() {
  revalidatePath("/pms", "layout");
}

// ───────────── 项目 ─────────────

const projectFields = z.object({
    name: z.string().trim().min(1, "请填写项目名称").max(100, "项目名称过长"),
    description: optStr(2000),
    icon: z.string().trim().min(1).max(8).default("🚀"),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "颜色格式不正确").default("#2383e2"),
    status: z.enum(PROJECT_STATUSES).default("PLANNING"),
    ownerId: z.string().min(1, "请选择项目负责人"),
    customerId: optStr(50),
    startDate: optDate,
    endDate: optDate,
    budget: z.coerce.number({ error: "预算必须是数字" }).min(0, "预算不能为负数").default(0),
    visibility: z.enum(["PRIVATE", "PUBLIC"]).default("PRIVATE"),
});
// 带 refine 的 schema 不能再 .partial()，因此更新时用 projectFields.partial() 并手动校验日期
const projectSchema = projectFields.refine((v) => !v.startDate || !v.endDate || v.startDate <= v.endDate, "结束日期不能早于开始日期");

export type ProjectInput = z.input<typeof projectSchema> & { memberIds?: string[]; createDoc?: boolean };

export async function createProject(input: ProjectInput) {
  return runAction("pms:write", async (user) => {
    const data = parseInput(projectSchema, input);
    await assertOwnerInScope(db, user, "pms", data.ownerId);
    const memberIds = [...new Set((input.memberIds ?? []).filter((id) => id && id !== data.ownerId))];
    const project = await db.$transaction(async (tx) => {
      const code = await nextCode(tx, "PRJ", 3);
      const p = await tx.project.create({
        data: {
          ...data,
          code,
          taskTypesReady: true,
          taskTypes: { create: DEFAULT_TASK_TYPES.map((t, i) => ({ name: t.name, color: t.color, sortOrder: i })) },
          members: {
            create: [{ userId: data.ownerId, role: "owner" }, ...memberIds.map((userId) => ({ userId, role: "member" }))],
          },
        },
      });
      if (input.createDoc) await createProjectSpace(tx, p, { actorId: user.id, createOverview: true });
      await audit(tx, { entityType: "project", entityId: p.id, action: "created", detail: p.name, userId: user.id });
      await notify(tx, {
        userIds: [data.ownerId, ...memberIds],
        actorId: user.id,
        type: "task",
        title: `${user.name} 邀请你加入项目「${p.name}」`,
        link: `/pms/projects/${p.id}`,
      });
      return p;
    });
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
    if (patch.ownerId && patch.ownerId !== before.ownerId) await assertOwnerInScope(db, user, "pms", patch.ownerId);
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
    await db.$transaction(async (tx) => {
      const taskIds = (await tx.task.findMany({ where: { projectId: id }, select: { id: true } })).map((t) => t.id);
      await tx.comment.deleteMany({ where: { targetType: "task", targetId: { in: taskIds } } });
      await tx.project.delete({ where: { id } });
      await audit(tx, { entityType: "project", entityId: id, action: "deleted", detail: p.name, userId: user.id });
    });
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
    if (!target || !target.active) throw new Error("用户不存在或已停用");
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
    revalidatePms();
  });
}

// ───────────── 里程碑 ─────────────

const milestoneSchema = z.object({
  name: z.string().trim().min(1, "请填写里程碑名称").max(100),
  description: optStr(1000),
  dueDate: optDate,
  status: z.enum(["OPEN", "DONE"]).optional(),
});
export type MilestoneInput = z.input<typeof milestoneSchema>;

export async function createMilestone(projectId: string, input: MilestoneInput) {
  return runAction("pms:view", async (user) => {
    await assertManageProject(user, projectId);
    const data = parseInput(milestoneSchema, input);
    await db.milestone.create({ data: { ...data, projectId } });
    revalidatePms();
  });
}

export async function updateMilestone(id: string, input: Partial<MilestoneInput>) {
  return runAction("pms:view", async (user) => {
    const m = await db.milestone.findUnique({ where: { id } });
    if (!m) throw new Error("里程碑不存在");
    await assertManageProject(user, m.projectId);
    const data = parseInput(milestoneSchema.partial(), input);
    const patch = pickProvided(data, input);
    await db.$transaction(async (tx) => {
      await tx.milestone.update({ where: { id }, data: patch });
      if (patch.status && patch.status !== m.status) {
        await audit(tx, {
          entityType: "project",
          entityId: m.projectId,
          action: "milestone",
          detail: `里程碑「${m.name}」${MILESTONE_STATUS[patch.status].label}`,
          userId: user.id,
        });
      }
    });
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

export async function createTask(projectId: string, input: TaskInput) {
  return runAction("pms:view", async (user) => {
    const task = await db.$transaction((tx) => pmsService.createTask(tx, user, projectId, input));
    revalidatePms();
    return { id: task.id };
  });
}

export async function updateTask(id: string, input: TaskInput) {
  return runAction("pms:view", async (user) => {
    await db.$transaction((tx) => pmsService.updateTask(tx, user, id, input));
    revalidatePms();
  });
}

export async function moveTask(id: string, status: pmsService.TaskStatus, sortOrder: number) {
  return runAction("pms:view", async (user) => {
    await db.$transaction((tx) => pmsService.moveTask(tx, user, id, status, sortOrder));
    revalidatePms();
  });
}

export async function deleteTask(id: string) {
  return runAction("pms:view", async (user) => {
    const r = await db.$transaction((tx) => pmsService.deleteTask(tx, user, id));
    revalidatePms();
    return r;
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

const timeLogSchema = z.object({
  hours: z.coerce.number({ error: "请输入工时" }).positive("工时必须大于 0").max(24, "单次登记不能超过 24 小时"),
  date: z
    .string()
    .nullish()
    .transform((v) => parseDateInput(v ?? null) ?? new Date()),
  note: optStr(500),
});

export async function addTimeLog(taskId: string, input: z.input<typeof timeLogSchema>) {
  return runAction("pms:view", async (user) => {
    const t = await db.task.findUnique({ where: { id: taskId } });
    if (!t) throw new Error("任务不存在");
    await assertEditTasks(user, t.projectId);
    const data = parseInput(timeLogSchema, input);
    await db.$transaction(async (tx) => {
      await tx.timeLog.create({ data: { ...data, taskId, userId: user.id } });
      await audit(tx, { entityType: "task", entityId: taskId, action: "timelog", detail: `登记了 ${data.hours} 小时工时`, userId: user.id });
    });
    revalidatePms();
  });
}

export async function deleteTimeLog(id: string) {
  return runAction("pms:view", async (user) => {
    const log = await db.timeLog.findUnique({ where: { id }, include: { task: true } });
    if (!log) throw new Error("工时记录不存在");
    if (log.userId !== user.id) await assertManageProject(user, log.task.projectId);
    await db.timeLog.delete({ where: { id } });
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
