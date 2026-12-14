import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { enqueueOrcaCommand } from "@/lib/orca/commands";
import { assertOrcaPluginEnabled, assertOrcaView, OrcaPluginError, recordOrcaDeniedAudit, reloadFreshUserForTx, withDeferredDeniedAudits, type OrcaActor } from "@/lib/orca/guard";
import { assertOrcaBotCapability, loadOwnershipScope } from "@/lib/orca/ownership";
import { sanitizeOrcaText } from "@/lib/orca/redact";
import { audit } from "@/lib/services/notify";
import { canAccessLogicalProject, isOaProjectVisibleToUser, resolveV3Access } from "./access";
import { assertBindableHostSetup } from "./dispatch-host";
import { buildTaskBriefContext, createOrcaTaskLinks } from "./task-links";
import { loadVisibleProjectIdentities } from "./project-identity";
import { runSqliteImmediateTx } from "./tx";
import { resolveTaskMentions } from "./task-mentions";

function parseInput<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "请求参数不完整或格式不正确");
  return parsed.data;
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
 * 为专职 Bot 新开专题话题（所有者或被授权人）：
 * - 支持携带 taskIds / oaProjectId，由服务端按 taskVisibleWhere + canSeeOaProject 组装脱敏任务简报；
 * - 载荷分离 instruction（主人可信指令，不套围栏）与 contextBlock（OA 任务上下文，桥端套围栏），同时保留合并后的 body 兼容旧桥；
 * - 写入 OrcaTaskLink（含被动态文本识别），待 bot.start_topic 命令完成后自动回填新会话 sessionId。
 */
/** 话题授权前半段（插件启用 + orca:view + Bot 访问权），解析输入前的前置检查；写锁内用 freshUser 原样重跑。 */
async function authorizeBotTopicSubject(c: DbClient, u: OrcaActor, botId: string): Promise<void> {
  await assertOrcaPluginEnabled(c);
  await assertOrcaView(c, u, "bot_start_topic");
  await assertOrcaBotCapability(c, u, botId, "use", "bot_start_topic");
}

/**
 * 话题授权后半段（bot 行 → OA 项目可见性 → 逻辑项目可见且已绑定），顺序即安全语义：
 * OA 项目必须先可见，不可见 / 不存在时连 ProjectOrcaBinding 都不能查（绑定关系本身即泄露面），
 * 无权、不存在与未绑定不可区分：一律 404 + 恰好一条 denied 审计。返回写锁内重新读取的 bot 行与访问范围。
 */
async function authorizeBotTopicInput(c: DbClient, u: OrcaActor, botId: string, v: z.output<typeof botTopicSchema>): Promise<{ bot: NonNullable<Awaited<ReturnType<DbClient["orcaBot"]["findUnique"]>>>; access: Awaited<ReturnType<typeof resolveV3Access>> }> {
  const bot = await c.orcaBot.findUnique({ where: { id: botId } });
  if (!bot?.instanceId) throw new OrcaPluginError(409, "host_unmanaged", "Bot 不属于可寻址受管实例");
  if (v.oaProjectId && !(await isOaProjectVisibleToUser(c, u, v.oaProjectId))) {
    await recordOrcaDeniedAudit(c, u, "project", v.oaProjectId, "越权拦截：发起 Bot 话题时引用了不存在或无权访问的 OA 项目");
    throw new OrcaPluginError(404, "not_found", "关联的 OA 项目不存在或无权访问");
  }
  const access = await resolveV3Access(c, u);
  if (v.orcaProjectRefId) {
    // 引用的逻辑项目必须对调用方可见（自有有效检出 ∪ 绑定到可见 OA 项目，与逻辑项目详情 404 同一判定）；
    // 同时给了 oaProjectId 时还必须确实绑定到该 OA 项目。无权、不存在与未绑定不可区分：一律 404 + denied 审计，不写任何数据、不下发命令
    const visible = canAccessLogicalProject(access, v.orcaProjectRefId);
    const unbound = visible && !!v.oaProjectId
      && (await c.projectOrcaBinding.count({ where: { projectId: v.oaProjectId, orcaProjectRefId: v.orcaProjectRefId } })) === 0;
    if (!visible || unbound) {
      await recordOrcaDeniedAudit(c, u, "orca_project", v.orcaProjectRefId, unbound ? "越权拦截：发起 Bot 话题时引用了未绑定到所选 OA 项目的逻辑项目" : "越权拦截：发起 Bot 话题时引用了无权访问的逻辑项目");
      throw new OrcaPluginError(404, "not_found", "逻辑项目不存在或无权访问");
    }
  }
  return { bot, access };
}

/**
 * 为专职 Bot 新开专题话题（所有者或被授权人）：
 * - 支持携带 taskIds / oaProjectId，由服务端按 taskVisibleWhere + canSeeOaProject 组装脱敏任务简报；
 * - 载荷分离 instruction（主人可信指令，不套围栏）与 contextBlock（OA 任务上下文，桥端套围栏），同时保留合并后的 body 兼容旧桥；
 * - 写入 OrcaTaskLink（含被动态文本识别），待 bot.start_topic 命令完成后自动回填新会话 sessionId。
 * 全部授权复查与数据组装在写锁内用 freshUser 重跑，锁外预检的任何结果都进不了命令载荷；
 * 锁内任何一步抛出即整体回滚（0 命令、0 关联），拒绝审计经 withDeferredDeniedAudits 缓冲在回滚后补写。
 */
export async function enqueueBotTopic(
  client: DbClient,
  user: OrcaActor,
  botId: string,
  raw: unknown,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
) {
  return withDeferredDeniedAudits(client, async () => {
    await authorizeBotTopicSubject(client, user, botId);
    const v = parseInput(botTopicSchema, raw);
    // 锁外预检（结果绝不进命令）：快速拒绝明显无权 / 失效的引用，真正的授权与取值都在写锁内重跑
    await authorizeBotTopicInput(client, user, botId, v);

    const cleanSubject = sanitizeOrcaText(v.subject);
    const cleanInstruction = sanitizeOrcaText(v.body);

    await opts.beforeCommit?.();
    const wakes: (() => Promise<boolean>)[] = [];
    const result = await runSqliteImmediateTx(client, async (tx) => {
      let freshUser: OrcaActor;
      try {
        freshUser = await reloadFreshUserForTx(tx, user);
      } catch (error) {
        await recordOrcaDeniedAudit(tx, user, "orca_bot", botId, "越权拦截：发起 Bot 话题提交前账号已停用");
        throw error;
      }
      await authorizeBotTopicSubject(tx, freshUser, botId);
      const { bot, access } = await authorizeBotTopicInput(tx, freshUser, botId, v);

      // 手工名，否则由调用方可见的有效检出重算的派生名（有自有检出时只取自有检出）：失效检出与他人检出派生的名称不进话题简报
      const logicalProjectName = v.orcaProjectRefId
        ? (await loadVisibleProjectIdentities(tx, [v.orcaProjectRefId], access.scope.ownedInstanceIds)).get(v.orcaProjectRefId)?.name ?? null
        : null;

      const explicitTaskIds = v.taskIds ?? [];
      const hasExplicitContext = explicitTaskIds.length > 0 || !!v.oaProjectId;
      const brief = hasExplicitContext
        ? await buildTaskBriefContext(tx, freshUser, {
            taskIds: explicitTaskIds,
            oaProjectId: v.oaProjectId ?? null,
            logicalProjectName,
            strictTaskIds: true,
          })
        : { contextBlock: "", tasks: [], oaProjectId: null };

      const mentions = await resolveTaskMentions(tx, freshUser, `${cleanSubject}\n${cleanInstruction}`);
      const explicitSet = new Set(brief.tasks.map((t) => t.id));
      const detectedTasks = mentions
        .filter((m) => !explicitSet.has(m.taskId))
        .map((m) => ({ id: m.taskId, projectId: m.projectId }));

      const contextBlock = brief.contextBlock || null;
      const mergedBody = contextBlock ? `${cleanInstruction}\n\n${contextBlock}` : cleanInstruction;

      const cmd = await enqueueOrcaCommand(tx, {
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
        requestedById: freshUser.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (wake) => wakes.push(wake),
      });
      const enriched = cmd as typeof cmd & { hostOffline?: boolean; message?: string };
      await audit(tx, { entityType: "orca_command", entityId: botId, action: "bot_start_topic", detail: ` enqueue bot.start_topic`, userId: freshUser.id });

      if (brief.tasks.length > 0) {
        await createOrcaTaskLinks(tx, {
          tasks: brief.tasks,
          botId: bot.id,
          sessionId: null,
          commandId: cmd.id,
          source: v.source ?? "composer",
          createdById: freshUser.id,
        });
      }
      if (detectedTasks.length > 0) {
        await createOrcaTaskLinks(tx, {
          tasks: detectedTasks,
          botId: bot.id,
          sessionId: null,
          commandId: cmd.id,
          source: "text_detect",
          createdById: freshUser.id,
        });
      }

      return {
        commandId: cmd.id,
        queued: true as const,
        hostOffline: enriched.hostOffline === true,
        message: enriched.message,
        ...(brief.tasks.length || detectedTasks.length
          ? { linkedTaskIds: [...new Set([...brief.tasks.map((t) => t.id), ...detectedTasks.map((t) => t.id)])] }
          : {}),
      };
    }, { timeout: 30_000, maxWait: 5_000 });
    for (const wake of wakes) void wake();
    return result;
  });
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
  const ownership = await loadOwnershipScope(client, user);
  const parsed = bindLogicalSchema.safeParse(raw);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "绑定参数不正确");
  const v = parsed.data;
  const setup = await client.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId } });
  if (!setup || setup.projectId !== logicalProjectId || setup.removedAt) {
    throw new OrcaPluginError(400, "invalid_payload", "默认主机检出必须属于该逻辑项目且未被移除");
  }
  if (!ownership.ownedInstanceIds.has(setup.instanceId)) {
    await recordOrcaDeniedAudit(client, user, "orca_project", logicalProjectId, "越权拦截：尝试绑定他人实例上的逻辑项目检出");
    throw new OrcaPluginError(404, "not_found", "逻辑项目不存在或无权访问");
  }
  const pinned = (v.hostPolicy ?? "AUTO") === "PINNED";
  await assertBindableHostSetup(client, v.defaultHostSetupId, { pinned });
  if (!setup.legacyRepoId) throw new OrcaPluginError(409, "host_unmanaged", "该检出没有对应的受管仓库，无法绑定");
  if (v.workMode === "BOT_LED") {
    if (!v.leadBotId) throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 模式必须指定 lead Bot");
    const lead = await client.orcaBot.findUnique({ where: { id: v.leadBotId }, select: { roleTag: true } });
    if (!lead || lead.roleTag !== "coordinator") throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 的 lead Bot 必须是 coordinator 角色");
    if (!ownership.ownedBotIds.has(v.leadBotId)) {
      await recordOrcaDeniedAudit(client, user, "orca_bot", v.leadBotId, "越权拦截：尝试将他人 Bot 设为 lead");
      throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 的 lead Bot 必须是本人所有的 Bot");
    }
  }
  const { assertCanManageTargetProject, assertCanSyncCreateProject, assertOwnedBotRows, bindRepoToProject, syncRepoToNewProject, setProjectBots, updateProjectBindingPolicy } = await import("@/lib/orca/service");

  // 权限预检（事务外）：create 复用 syncRepoToNewProject 的 pms:write / pms 停用校验；
  // bind 的幂等重绑定也会改写既有绑定与策略，必须在任何 mutation 前完成项目管理权校验
  if (v.mode === "create") {
    if (!v.newProject?.name) throw new OrcaPluginError(400, "invalid_payload", "create 模式缺少新项目字段");
    await assertCanSyncCreateProject(client, user);
  } else {
    if (!v.oaProjectId) throw new OrcaPluginError(400, "invalid_payload", "bind 模式缺少 oaProjectId");
    await assertCanManageTargetProject(client, user, v.oaProjectId, "orca_binding", "bind_logical_project");
  }
  const botIdsToCheck = [...new Set([...(v.botIds ?? []), ...(v.leadBotId ? [v.leadBotId] : [])])];
  if (botIdsToCheck.length) await assertOwnedBotRows(client, user, botIdsToCheck, "bind_logical_project");

  // 整个写入链在单一写锁事务内完成：任一步失败整体回滚；锁内越权拒绝的 denied 审计经缓冲在回滚后落库
  return withDeferredDeniedAudits(client, () => runSqliteImmediateTx(client, async (tx) => {
    // 事务内复核：检出仍存在、属于该逻辑项目、仍在本人实例上、节点未被撤销/移除（预检与入事务之间存在竞态窗口）
    const fresh = await tx.orcaHostSetup.findUnique({
      where: { id: v.defaultHostSetupId },
      select: { id: true, projectId: true, removedAt: true, legacyRepoId: true, instanceId: true },
    });
    if (!fresh || fresh.projectId !== logicalProjectId || fresh.removedAt) {
      throw new OrcaPluginError(400, "invalid_payload", "默认主机检出必须属于该逻辑项目且未被移除");
    }
    if (!(await loadOwnershipScope(tx, user)).ownedInstanceIds.has(fresh.instanceId)) {
      await recordOrcaDeniedAudit(tx, user, "orca_project", logicalProjectId, "越权拦截：尝试绑定他人实例上的逻辑项目检出");
      throw new OrcaPluginError(404, "not_found", "逻辑项目不存在或无权访问");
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
    const bindingPatch: { repoId?: string; orcaProjectRefId?: string; createdById?: string } = {};
    if (binding.repoId !== legacyRepoId) bindingPatch.repoId = legacyRepoId;
    if (!binding.orcaProjectRefId) bindingPatch.orcaProjectRefId = logicalProjectId;
    if (!binding.createdById) bindingPatch.createdById = user.id;
    if (Object.keys(bindingPatch).length > 0) {
      await tx.projectOrcaBinding.update({ where: { id: binding.id }, data: bindingPatch });
    }
    const effectiveRepoId = bindingPatch.repoId ?? binding.repoId;
    if (v.botIds?.length) {
      await setProjectBots(tx, user, { projectId, botIds: v.botIds, primaryBotId: v.leadBotId ?? null });
    }
    await updateProjectBindingPolicy(tx, user, {
      projectId,
      repoId: effectiveRepoId,
      defaultHostSetupId: v.defaultHostSetupId,
      hostPolicy: v.hostPolicy ?? "AUTO",
      pushRemoteName: v.pushRemoteName ?? undefined,
      defaultWorkMode: v.workMode,
      leadBotId: v.leadBotId ?? undefined,
    });
    await audit(tx, { entityType: "orca_project", entityId: logicalProjectId, action: v.mode === "create" ? "logical_project_bind_create" : "logical_project_bind", detail: ` binding=${binding.id} project=${projectId}`, userId: user.id });
    return { bindingId: binding.id, projectId, logicalProjectId };
  }, { timeout: 20000 }));
}
