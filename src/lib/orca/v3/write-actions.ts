import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { enqueueOrcaCommand } from "@/lib/orca/commands";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, recordOrcaDeniedAudit, type OrcaActor } from "@/lib/orca/guard";
import { sanitizeOrcaText } from "@/lib/orca/redact";
import { audit } from "@/lib/services/notify";
import { assertBindableHostSetup } from "./dispatch-host";
import { withOrcaWriteTransaction } from "./tx";
import { buildTaskBriefContext, createOrcaTaskLinks } from "./task-links";
import { resolveTaskMentions } from "./task-mentions";

function parseInput<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "请求参数不完整或格式不正确");
  return parsed.data;
}

async function finishEnqueue(client: DbClient, user: OrcaActor, input: Parameters<typeof enqueueOrcaCommand>[1], action: string, entityId: string) {
  const cmd = await enqueueOrcaCommand(client, input);
  const enriched = cmd as typeof cmd & { hostOffline?: boolean; message?: string };
  await audit(client, { entityType: "orca_command", entityId, action, detail: ` enqueue ${input.commandType}`, userId: user.id });
  return { commandId: cmd.id, queued: true as const, hostOffline: enriched.hostOffline === true, message: enriched.message };
}

const botTopicSchema = z.object({
  subject: z.string().trim().min(1, "请填写话题标题").max(160),
  body: z.string().trim().min(1, "请填写话题内容").max(8000),
  taskIds: z.array(z.string().trim().min(1).max(64)).max(5, "单次最多关联 5 个任务").optional(),
  oaProjectId: z.string().trim().min(1).max(64).nullish(),
  orcaProjectRefId: z.string().trim().min(1).max(64).nullish(),
  source: z.enum(["composer", "task_drawer", "project_view"]).optional(),
});

/**
 * 为专职 Bot 新开专题话题（仅 orca:admin）：
 * - 支持携带 taskIds / oaProjectId，由服务端按 taskVisibleWhere + canSeeOaProject 组装脱敏任务简报；
 * - 载荷分离 instruction（主人可信指令，不套围栏）与 contextBlock（OA 任务上下文，桥端套围栏），同时保留合并后的 body 兼容旧桥；
 * - 写入 OrcaTaskLink（含被动态文本识别），待 bot.start_topic 命令完成后自动回填新会话 sessionId。
 */
export async function enqueueBotTopic(client: DbClient, user: OrcaActor, botId: string, raw: unknown) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, "bot_start_topic");
  const v = parseInput(botTopicSchema, raw);
  const bot = await client.orcaBot.findUnique({ where: { id: botId } });
  if (!bot?.instanceId) throw new OrcaPluginError(409, "host_unmanaged", "Bot 不属于可寻址受管实例");

  const cleanSubject = sanitizeOrcaText(v.subject);
  const cleanInstruction = sanitizeOrcaText(v.body);

  let logicalProjectName: string | null = null;
  if (v.orcaProjectRefId) {
    const lp = await client.orcaProject.findUnique({
      where: { id: v.orcaProjectRefId },
      select: { customName: true, displayName: true },
    });
    if (lp) logicalProjectName = lp.customName || lp.displayName;
  }

  const explicitTaskIds = v.taskIds ?? [];
  const hasExplicitContext = explicitTaskIds.length > 0 || !!v.oaProjectId;
  const brief = hasExplicitContext
    ? await buildTaskBriefContext(client, user, {
        taskIds: explicitTaskIds,
        oaProjectId: v.oaProjectId ?? null,
        logicalProjectName,
        strictTaskIds: true,
      })
    : { contextBlock: "", tasks: [], oaProjectId: null };

  const mentions = await resolveTaskMentions(client, user, `${cleanSubject}\n${cleanInstruction}`);
  const explicitSet = new Set(brief.tasks.map((t) => t.id));
  const detectedTasks = mentions
    .filter((m) => !explicitSet.has(m.taskId))
    .map((m) => ({ id: m.taskId, projectId: m.projectId }));

  const contextBlock = brief.contextBlock || null;
  const mergedBody = contextBlock ? `${cleanInstruction}\n\n${contextBlock}` : cleanInstruction;

  const enqueued = await finishEnqueue(
    client,
    user,
    {
      nodeId: "",
      targetInstanceId: bot.instanceId,
      hostId: bot.hostId,
      projectId: brief.oaProjectId ?? null,
      taskId: brief.tasks[0]?.id ?? null,
      commandType: "bot.start_topic",
      payload: {
        botId: bot.id,
        orcaBotId: bot.orcaBotId,
        botName: bot.name,
        subject: cleanSubject,
        instruction: cleanInstruction,
        ...(contextBlock ? { contextBlock } : {}),
        body: mergedBody,
        ...(brief.tasks.length ? { taskIds: brief.tasks.map((t) => t.id) } : {}),
        ...(brief.oaProjectId ? { oaProjectId: brief.oaProjectId } : {}),
        ...(v.orcaProjectRefId ? { orcaProjectRefId: v.orcaProjectRefId } : {}),
      },
      requestedById: user.id,
    },
    "bot_start_topic",
    botId,
  );

  if (brief.tasks.length > 0) {
    await createOrcaTaskLinks(client, {
      tasks: brief.tasks,
      botId: bot.id,
      sessionId: null,
      commandId: enqueued.commandId,
      source: v.source ?? "composer",
      createdById: user.id,
    });
  }
  if (detectedTasks.length > 0) {
    await createOrcaTaskLinks(client, {
      tasks: detectedTasks,
      botId: bot.id,
      sessionId: null,
      commandId: enqueued.commandId,
      source: "text_detect",
      createdById: user.id,
    });
  }

  return {
    ...enqueued,
    ...(brief.tasks.length || detectedTasks.length
      ? { linkedTaskIds: [...new Set([...brief.tasks.map((t) => t.id), ...detectedTasks.map((t) => t.id)])] }
      : {}),
  };
}

const bindLogicalSchema = z.object({
  mode: z.enum(["bind", "create"]),
  oaProjectId: z.string().min(1).optional(),
  newProject: z.object({
    name: z.string().trim().min(1).max(100),
    code: z.string().trim().max(20).optional(),
    description: z.string().trim().max(2000).nullish(),
    visibility: z.enum(["PRIVATE", "PUBLIC"]).optional(),
    memberIds: z.array(z.string().min(1)).max(100).optional(),
    createDoc: z.boolean().optional(),
  }).optional(),
  defaultHostSetupId: z.string().min(1),
  pushRemoteName: z.string().trim().max(120).nullish(),
  workMode: z.enum(["BOT_LED", "WORKER_DIRECT"]),
  botIds: z.array(z.string().min(1)).max(30).optional(),
  leadBotId: z.string().min(1).nullish(),
  hostPolicy: z.enum(["AUTO", "PINNED"]).optional(),
});

/** E9：逻辑项目级绑定入口。解析 setup -> legacy repo -> 委托 bindRepoToProject / syncRepoToNewProject。
 * 权限预检在事务外（denied 审计须落库），此后整个写入链在单一写事务内完成：任一步失败整体回滚，绝不留半提交状态。 */
export async function bindLogicalProject(client: DbClient, user: OrcaActor, logicalProjectId: string, raw: unknown) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, "logical_project_bind");
  const parsed = bindLogicalSchema.safeParse(raw);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "绑定参数不正确");
  const v = parsed.data;
  const setup = await client.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId } });
  if (!setup || setup.projectId !== logicalProjectId || setup.removedAt) {
    throw new OrcaPluginError(400, "invalid_payload", "默认主机检出必须属于该逻辑项目且未被移除");
  }
  const pinned = (v.hostPolicy ?? "AUTO") === "PINNED";
  await assertBindableHostSetup(client, v.defaultHostSetupId, { pinned });
  if (!setup.legacyRepoId) throw new OrcaPluginError(409, "host_unmanaged", "该检出没有对应的受管仓库，无法绑定");
  if (v.workMode === "BOT_LED") {
    if (!v.leadBotId) throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 模式必须指定 lead Bot");
    const lead = await client.orcaBot.findUnique({ where: { id: v.leadBotId }, select: { roleTag: true } });
    if (!lead || lead.roleTag !== "coordinator") throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 的 lead Bot 必须是 coordinator 角色");
  }
  const { bindRepoToProject, syncRepoToNewProject, setProjectBots, updateProjectBindingPolicy, assertCanManageOrcaTargetProject, assertCanSyncCreateProject } = await import("@/lib/orca/service");

  // 权限预检（事务外）：bind 复用 bindRepoToProject 的项目管理校验，create 复用 syncRepoToNewProject 的 pms:write / pms 停用校验
  if (v.mode === "create") {
    if (!v.newProject?.name) throw new OrcaPluginError(400, "invalid_payload", "create 模式缺少新项目字段");
    await assertCanSyncCreateProject(client, user);
  } else {
    if (!v.oaProjectId) throw new OrcaPluginError(400, "invalid_payload", "bind 模式缺少 oaProjectId");
    await assertCanManageOrcaTargetProject(client, user, v.oaProjectId, "orca_binding", "bind_repo_to_project");
  }

  let boundResult: { bindingId: string; projectId: string; logicalProjectId: string };
  try {
    boundResult = await withOrcaWriteTransaction(client, async (tx) => {
    // 事务内复核：检出仍存在、属于该逻辑项目、节点未被撤销/移除（预检与入事务之间存在竞态窗口）
    const fresh = await tx.orcaHostSetup.findUnique({
      where: { id: v.defaultHostSetupId },
      select: { id: true, projectId: true, removedAt: true, legacyRepoId: true },
    });
    if (!fresh || fresh.projectId !== logicalProjectId || fresh.removedAt) {
      throw new OrcaPluginError(400, "invalid_payload", "默认主机检出必须属于该逻辑项目且未被移除");
    }
    await assertBindableHostSetup(tx, v.defaultHostSetupId, { pinned });
    if (!fresh.legacyRepoId) throw new OrcaPluginError(409, "host_unmanaged", "该检出没有对应的受管仓库，无法绑定");
    const legacyRepoId = fresh.legacyRepoId;

    let projectId: string;
    if (v.mode === "create") {
      const created = await syncRepoToNewProject(tx, user, {
        repoId: legacyRepoId,
        name: v.newProject!.name,
        code: v.newProject!.code,
        description: v.newProject!.description ?? null,
        visibility: v.newProject!.visibility ?? "PRIVATE",
        botIds: [],
        memberIds: v.newProject!.memberIds ?? [],
        createDoc: v.newProject!.createDoc ?? false,
      });
      projectId = created.project.id;
    } else {
      projectId = v.oaProjectId!;
      // 幂等：同一 OA 项目已绑定同逻辑项目另一 setup 的 legacy repo 时，更新既有绑定而非新建
      const existing = await tx.projectOrcaBinding.findFirst({ where: { projectId, orcaProjectRefId: logicalProjectId } });
      if (!existing) {
        await bindRepoToProject(tx, user, { projectId, repoId: legacyRepoId, orcaProjectRefId: logicalProjectId });
      }
    }

    const binding = await tx.projectOrcaBinding.findFirst({ where: { projectId, orcaProjectRefId: logicalProjectId } })
      ?? await tx.projectOrcaBinding.findUnique({ where: { projectId_repoId: { projectId, repoId: legacyRepoId } } });
    if (!binding) throw new OrcaPluginError(500, "internal_error", "绑定行创建失败");
    if (binding.repoId !== legacyRepoId || !binding.orcaProjectRefId) {
      await tx.projectOrcaBinding.update({ where: { id: binding.id }, data: { orcaProjectRefId: logicalProjectId } });
    }
    if (v.botIds?.length) {
      await setProjectBots(tx, user, { projectId, botIds: v.botIds, primaryBotId: v.leadBotId ?? null });
    }
    await updateProjectBindingPolicy(tx, user, {
      projectId,
      repoId: binding.repoId,
      defaultHostSetupId: v.defaultHostSetupId,
      hostPolicy: v.hostPolicy ?? "AUTO",
      pushRemoteName: v.pushRemoteName ?? undefined,
      defaultWorkMode: v.workMode,
      leadBotId: v.leadBotId ?? undefined,
    });
    await audit(tx, { entityType: "orca_project", entityId: logicalProjectId, action: v.mode === "create" ? "logical_project_bind_create" : "logical_project_bind", detail: ` binding=${binding.id} project=${projectId}`, userId: user.id });
    return { bindingId: binding.id, projectId, logicalProjectId };
    }, { timeout: 20000 });
  } catch (err) {
    // 锁内越权拒绝随回滚丢失 denied 审计：在根客户端上补写一次后再抛出（预检拒绝在 try 外，不会重复写）
    if (err instanceof OrcaPluginError && err.deniedAudit) {
      const full = client as unknown as { $transaction?: unknown };
      if (typeof full.$transaction === "function") {
        const da = err.deniedAudit;
        await recordOrcaDeniedAudit(client, da.userId ? { id: da.userId } : null, da.entityType, da.entityId, da.detail);
      }
    }
    throw err;
  }
  return boundResult;
}
