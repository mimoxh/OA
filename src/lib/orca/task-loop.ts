/**
 * Orca Phase 2 任务自动研发全闭环服务（不依赖 next/*，供 RSC / API / Server Actions / 测试共用）。
 *
 * 状态机：
 * DRAFT -> QUEUED -> PLANNING -> AWAITING_APPROVAL -> DEVELOPING -> QA_REVIEWING -> PR_READY
 *   ├─ CHANGES_REQUESTED -> DEVELOPING -> QA_REVIEWING -> PR_READY
 *   └─ MERGING -> MERGED（同时推进 Task.status = DONE，可选触发合并后专职 Bot 接力）
 * 任意活跃阶段 -> FAILED（可重试）| CANCELED（已中止）
 *
 * 权限铁律：
 * - 派单 / 专职 Bot 会诊：需插件已启用 + orca:dispatch + 任务编辑权 + 目标仓/Bot 均属于当前项目白名单；
 * - 拍板确认 / 提交方案反馈 / 打回修改 / 合并 PR / 中止流程：
 *   服务端硬锁死仅限「超级管理员 || canManageProject(user, projectId) || task.reporterId === user.id」，
 *   违者一律 403 forbidden + recordOrcaDeniedAudit；
 * - 任务富上下文拉取（/api/orca/bridge/tasks/[taskId]/context）：
 *   关联云文档正文必须以触发人/报告人真实权限调用 getDocAccess 校验 canRead，无权绝不导出标题或正文。
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { splitDocLinks } from "@/lib/base/core/doc-link";
import { extractText, parseContent } from "@/lib/docs/content";
import { getDocAccess, loadDocUser } from "@/lib/docs/access";
import { docToMarkdown } from "@/lib/docs/markdown";
import { queueTaskChanged } from "@/lib/im/task-cards";
import { getTaskHref } from "@/lib/pms/links";
import { canEditTask, canViewTask, taskAudienceIds } from "@/lib/pms/task-access";
import { resolveTaskUploadPath } from "@/lib/pms/task-attachments";
import { taskCode } from "@/lib/pms/task-project";
import { publish } from "@/lib/realtime/publish";
import { audit, notify } from "@/lib/services/notify";
import { getStorage } from "@/lib/storage";
import {
  enqueueOrcaCommand,
  redactJsonValue,
  upsertIncrementalSession,
  type IncrementalSessionPayload,
} from "./commands";
import {
  assertCanApproveOrMergeOrcaTask,
  assertOrcaDispatch,
  assertOrcaPluginEnabled,
  canApproveOrMergeOrcaTask,
  hasOrcaDispatch,
  hasOrcaView,
  isOrcaPluginEnabled,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  type OrcaActor,
} from "./guard";
import { redactOptional, redactSecrets } from "./redact";
import { safeExternalWebUrl } from "./remotes";
import {
  looksLikeHostPath,
  normalizeBotRoleTag,
  normalizeExecutionMode,
  normalizeMergeStrategy,
  normalizeRunStatus,
  ORCA_EXECUTION_MODES,
  ORCA_MERGE_STRATEGIES,
  parseCommitsJson,
  parsePlanAnswersJson,
  parsePlanQuestionsJson,
  parseRemotesJson,
  safeJsonObject,
  type OrcaCommit,
  type OrcaExecutionMode,
  type OrcaMergeStrategy,
  type OrcaPlanQuestion,
  type OrcaRunStatus,
  type TaskOrcaEventDTO,
  type TaskOrcaPlanRevisionDTO,
  type TaskOrcaRunDTO,
} from "./types";
import { ensureOrcaBotVirtualUser } from "./virtual-user";

const MAX_DOC_CONTENT_CHARS = 20_000;
const ACTIVE_RUN_STATUSES = new Set<OrcaRunStatus>([
  "QUEUED",
  "PLANNING",
  "AWAITING_APPROVAL",
  "DEVELOPING",
  "QA_REVIEWING",
  "CHANGES_REQUESTED",
  "MERGING",
]);

async function publishTaskRunEvent(
  client: DbClient,
  taskId: string,
  projectId: string,
  status: string,
  statusText: string | null,
) {
  try {
    const userIds = await taskAudienceIds(client, taskId);
    if (!userIds.length) return;
    await publish([
      {
        userIds,
        event: {
          type: "orca.run.updated",
          taskId,
          projectId,
          status,
          statusText,
          at: new Date().toISOString(),
        },
      },
    ]);
  } catch {
    // 实时推送失败不影响业务提交
  }
}

async function resolveProjectActorUserNames(client: DbClient, userIds: readonly (string | null | undefined)[]) {
  const unique = [...new Set(userIds.filter((x): x is string => !!x))];
  if (!unique.length) return new Map<string, string>();
  const rows = await client.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(rows.map((u) => [u.id, u.name]));
}

/** 读取任务的 Orca 自动研发状态与完整事件/方案历史（插件关闭或无访问权限时返回 null） */
export async function getTaskOrcaRun(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
): Promise<TaskOrcaRunDTO | null> {
  if (!(await isOrcaPluginEnabled(client))) return null;
  if (!hasOrcaView(user)) return null;
  if (!(await canViewTask(client, user, taskId))) return null;

  const task = await client.task.findUnique({
    where: { id: taskId },
    select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
  });
  if (!task || !task.projectId) return null;

  const run = await client.taskOrcaRun.findUnique({
    where: { taskId },
    include: {
      targetRepo: {
        select: {
          id: true,
          displayName: true,
          remotesJson: true,
          host: { select: { name: true, online: true } },
        },
      },
      assignedBot: {
        select: {
          id: true,
          name: true,
          roleTag: true,
          specialty: true,
          virtualUser: { select: { userId: true } },
        },
      },
      sourceSession: { select: { id: true, title: true } },
      events: { orderBy: { createdAt: "asc" }, take: 120 },
    },
  });
  if (!run) return null;

  const [canApproveOrMerge, canEdit, pendingCommandCount, actorNames] = await Promise.all([
    canApproveOrMergeOrcaTask(client, user, task),
    canEditTask(client, user, task),
    client.orcaCommand.count({
      where: { taskId, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } },
    }),
    resolveProjectActorUserNames(
      client,
      run.events.map((e) => e.actorUserId),
    ),
  ]);

  const remotes = parseRemotesJson(run.targetRepo.remotesJson);
  const events: TaskOrcaEventDTO[] = run.events.map((e) => ({
    id: e.id,
    kind: e.kind,
    planVersion: e.planVersion,
    title: e.title,
    bodyMarkdown: e.bodyMarkdown,
    payload: safeJsonObject(e.payloadJson),
    actorUserId: e.actorUserId,
    actorUserName: e.actorUserId ? (actorNames.get(e.actorUserId) ?? null) : null,
    actorBotId: e.actorBotId,
    actorBotName: e.actorBotName,
    relatedSessionId: e.relatedSessionId,
    createdAt: e.createdAt.toISOString(),
  }));

  const planRevisions: TaskOrcaPlanRevisionDTO[] = events
    .filter((e) => e.kind === "plan_revision" && e.planVersion != null)
    .map((e) => {
      const p = e.payload ?? {};
      return {
        version: e.planVersion!,
        title: e.title,
        refinedSpecMarkdown: typeof p.refinedSpecMarkdown === "string" ? p.refinedSpecMarkdown : null,
        planMarkdown: typeof p.planMarkdown === "string" ? p.planMarkdown : e.bodyMarkdown,
        questions: parsePlanQuestionsJson(typeof p.questionsJson === "string" ? p.questionsJson : JSON.stringify(p.questions ?? [])),
        createdAt: e.createdAt,
        actorBotName: e.actorBotName,
        relatedSessionId: e.relatedSessionId,
      };
    });

  const consultations = events.filter((e) => e.kind === "bot_consult");
  const canDispatch = canEdit && hasOrcaDispatch(user);

  return {
    id: run.id,
    taskId: run.taskId,
    projectId: run.projectId,
    targetRepoId: run.targetRepoId,
    assignedBotId: run.assignedBotId,
    baseBranch: run.baseBranch,
    workBranch: run.workBranch,
    executionMode: normalizeExecutionMode(run.executionMode),
    acceptanceNotes: run.acceptanceNotes,
    includeDocsAndAttachments: run.includeDocsAndAttachments,
    sourceSessionId: run.sourceSessionId,
    sourceSessionTitle: run.sourceSession?.title ?? null,
    status: normalizeRunStatus(run.status),
    statusText: run.statusText,
    statusUpdatedAt: run.statusUpdatedAt?.toISOString() ?? null,
    currentPlanVersion: run.currentPlanVersion,
    refinedSpecMarkdown: run.refinedSpecMarkdown,
    planMarkdown: run.planMarkdown,
    questions: parsePlanQuestionsJson(run.questionsJson),
    answers: parsePlanAnswersJson(run.answersJson),
    commits: parseCommitsJson(run.commitShasJson),
    prNumber: run.prNumber,
    prUrl: safeExternalWebUrl(run.prUrl),
    prState: run.prState,
    testSummary: run.testSummary,
    qaVerdict: run.qaVerdict,
    qaSummary: run.qaSummary,
    mergeStrategy: run.mergeStrategy ? normalizeMergeStrategy(run.mergeStrategy) : null,
    mergeCommitSha: run.mergeCommitSha,
    worktreeCleaned: run.worktreeCleaned,
    lastError: run.lastError,
    planSessionId: run.planSessionId,
    devSessionId: run.devSessionId,
    qaSessionId: run.qaSessionId,
    targetRepo: {
      id: run.targetRepo.id,
      displayName: run.targetRepo.displayName,
      hostName: run.targetRepo.host.name,
      hostOnline: run.targetRepo.host.online,
      webUrl: remotes.find((r) => r.webUrl)?.webUrl ?? null,
    },
    assignedBot: {
      id: run.assignedBot.id,
      name: run.assignedBot.name,
      roleTag: normalizeBotRoleTag(run.assignedBot.roleTag),
      specialty: run.assignedBot.specialty,
      virtualUserId: run.assignedBot.virtualUser?.userId ?? null,
    },
    planRevisions,
    consultations,
    events,
    pendingCommandCount,
    canApproveOrMerge,
    canDispatch,
    canConsult: canDispatch,
    updatedAt: run.updatedAt.toISOString(),
    createdAt: run.createdAt.toISOString(),
  };
}

// ── 1. 派单给 Orca 专职 Bot（创建 / 启动自动研发闭环） ──

const dispatchTaskSchema = z.object({
  taskId: z.string().min(1),
  targetRepoId: z.string().min(1).optional(),
  assignedBotId: z.string().min(1).optional(),
  baseBranch: z.string().trim().max(120).optional(),
  executionMode: z.enum(ORCA_EXECUTION_MODES).optional(),
  acceptanceNotes: z.string().trim().max(4000).nullish(),
  includeDocsAndAttachments: z.boolean().optional().default(true),
  sourceSessionId: z.string().min(1).nullish(),
  /** false 表示仅保存 DRAFT 配置，不立即入队触发 */
  startNow: z.boolean().optional().default(true),
});

export type DispatchTaskToOrcaInput = z.input<typeof dispatchTaskSchema>;

export async function dispatchTaskToOrca(
  client: DbClient,
  user: OrcaActor,
  rawInput: DispatchTaskToOrcaInput,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ runId: string; commandId: string | null; status: OrcaRunStatus; virtualUserId: string }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaDispatch(client, user, `dispatch_task:${rawInput.taskId}`);

  const parsed = dispatchTaskSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "派单参数不正确");
  }
  const v = parsed.data;

  const task = await client.task.findUnique({
    where: { id: v.taskId },
    include: { project: { select: { id: true, code: true, name: true } } },
  });
  if (!task || !(await canViewTask(client, user, task.id))) {
    throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  }
  if (!(await canEditTask(client, user, task))) {
    throw new OrcaPluginError(403, "forbidden", "没有编辑该任务的权限，无法派单给 Orca");
  }
  if (!task.projectId || !task.project) {
    await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, "越权拦截：尝试将无项目独立任务派单给 Orca");
    throw new OrcaPluginError(400, "standalone_not_allowed", "独立任务无法指派给 Orca，请先将任务归入已绑定 Orca 的开发项目");
  }

  // 校验目标仓库必须在当前项目的 ProjectOrcaBinding 白名单内（防篡改参数跨项目偷调仓库）
  const bindings = await client.projectOrcaBinding.findMany({
    where: { projectId: task.projectId },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    include: {
      repo: {
        include: {
          host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } },
        },
      },
    },
  });
  if (bindings.length === 0) {
    await recordOrcaDeniedAudit(client, user, "orca_task_run", task.projectId, "越权拦截：尝试向未绑定 Orca 的项目派单");
    throw new OrcaPluginError(403, "project_not_bound", "当前项目尚未绑定 Orca 代码仓库，请联系管理员在项目「代码与 Orca」中绑定");
  }

  const chosenBinding = v.targetRepoId ? bindings.find((b) => b.repoId === v.targetRepoId) : bindings[0];
  if (!chosenBinding) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      `越权拦截：目标仓库 ${v.targetRepoId} 不在项目 ${task.projectId} 的 Orca 绑定白名单内`,
    );
    throw new OrcaPluginError(403, "repo_not_bound", "所选代码仓库不属于当前项目的 Orca 绑定白名单，已拦截跨项目调用");
  }

  // 校验目标专职 Bot 必须在当前项目的 ProjectOrcaBot 白名单内
  const projectBots = await client.projectOrcaBot.findMany({
    where: { projectId: task.projectId },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    include: {
      bot: {
        include: {
          host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } },
        },
      },
    },
  });
  if (projectBots.length === 0) {
    throw new OrcaPluginError(400, "no_project_bot", "当前项目尚未装配 Orca 专职 Bot，请先在项目「代码与 Orca」中装配 Bot 团队");
  }
  const chosenProjectBot = v.assignedBotId ? projectBots.find((pb) => pb.botId === v.assignedBotId) : projectBots[0];
  if (!chosenProjectBot) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      `越权拦截：专职 Bot ${v.assignedBotId} 未挂载到项目 ${task.projectId}`,
    );
    throw new OrcaPluginError(403, "bot_not_mounted", "所选 Orca 专职 Bot 未挂载到当前项目，已拦截跨项目调用");
  }

  const repo = chosenBinding.repo;
  const bot = chosenProjectBot.bot;
  const baseBranch = (v.baseBranch?.trim() || chosenBinding.targetBranch || repo.defaultBranch || repo.currentBranch || "main").slice(0, 120);
  const executionMode: OrcaExecutionMode = v.executionMode ?? normalizeExecutionMode(chosenBinding.defaultExecutionMode);
  const acceptanceNotes = redactOptional(v.acceptanceNotes?.trim() || null);

  // 校验可选 sourceSessionId（必须当前用户可见）
  let validSourceSessionId: string | null = null;
  if (v.sourceSessionId) {
    const ss = await client.orcaSession.findUnique({
      where: { id: v.sourceSessionId },
      select: { id: true, sharedProjectId: true },
    });
    if (ss) validSourceSessionId = ss.id;
  }

  const virtualUser = await ensureOrcaBotVirtualUser(client, bot);
  const now = new Date();
  const nextStatus: OrcaRunStatus = v.startNow ? "QUEUED" : "DRAFT";
  const statusText = v.startNow
    ? executionMode === "PLAN_FIRST"
      ? `已派单给 ${bot.name}，排队等待只读摸底代码并完善需求规划…`
      : `已派单给 ${bot.name}（免确认直通模式），排队等待拉起开发 Worker…`
    : "已配置 Orca 研发参数，等待手动触发";

  const run = await client.taskOrcaRun.upsert({
    where: { taskId: task.id },
    create: {
      taskId: task.id,
      projectId: task.projectId,
      targetRepoId: repo.id,
      assignedBotId: bot.id,
      baseBranch,
      executionMode,
      acceptanceNotes,
      includeDocsAndAttachments: v.includeDocsAndAttachments,
      sourceSessionId: validSourceSessionId,
      status: nextStatus,
      statusText,
      statusUpdatedAt: now,
      triggeredById: user.id,
    },
    update: {
      projectId: task.projectId,
      targetRepoId: repo.id,
      assignedBotId: bot.id,
      baseBranch,
      executionMode,
      acceptanceNotes,
      includeDocsAndAttachments: v.includeDocsAndAttachments,
      ...(validSourceSessionId ? { sourceSessionId: validSourceSessionId } : {}),
      status: nextStatus,
      statusText,
      statusUpdatedAt: now,
      lastError: null,
      triggeredById: user.id,
    },
  });

  // 同步任务负责人为受控虚拟执行者
  if (task.assigneeId !== virtualUser.userId) {
    await client.task.update({
      where: { id: task.id },
      data: { assigneeId: virtualUser.userId },
    });
  }

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "status_note",
      title: v.startNow
        ? `已派单给专职 Bot「${bot.name}」（${executionMode === "PLAN_FIRST" ? "先规划待拍板" : "直接开发提 PR"}）`
        : `已保存 Orca 研发配置（待触发）`,
      bodyMarkdown: `目标仓库：\`${repo.displayName}\` · 基线分支：\`${baseBranch}\`${acceptanceNotes ? `\n\n**补充验收要求**：${acceptanceNotes}` : ""}`,
      actorUserId: user.id,
      actorBotId: bot.id,
      actorBotName: bot.name,
    },
  });

  let commandId: string | null = null;
  if (v.startNow) {
    const commandType = executionMode === "PLAN_FIRST" ? "task.plan_requested" : "task.direct_develop";
    const cmd = await enqueueOrcaCommand(client, {
      nodeId: repo.host.nodeId,
      hostId: repo.host.id,
      projectId: task.projectId,
      taskId: task.id,
      commandType,
      payload: {
        runId: run.id,
        taskId: task.id,
        taskCode: taskCode(task),
        projectId: task.projectId,
        targetRepoId: repo.id,
        orcaRepoId: repo.orcaRepoId,
        repoDisplayName: repo.displayName,
        baseBranch,
        assignedBotId: bot.id,
        orcaBotId: bot.orcaBotId,
        botName: bot.name,
        botAgent: bot.agent,
        executionMode,
        enableQaReview: chosenBinding.enableQaReview,
        includeDocsAndAttachments: v.includeDocsAndAttachments,
        acceptanceNotes,
        sourceSessionId: run.sourceSessionId,
      },
      requestedById: user.id,
      wakeFetch: opts.wakeFetch,
    });
    commandId = cmd.id;
  }

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "dispatch",
    detail: `将任务 ${taskCode(task)} 派单给 Orca Bot「${bot.name}」（仓库 ${repo.displayName} @ ${baseBranch}，模式 ${executionMode}）`,
    userId: user.id,
  });

  await queueTaskChanged(client, [task.id]);
  await publishTaskRunEvent(client, task.id, task.projectId, nextStatus, statusText);

  return { runId: run.id, commandId, status: nextStatus, virtualUserId: virtualUser.userId };
}

/**
 * 任务创建或状态流转至 TODO 时，若负责人为 Orca 虚拟 Bot 且项目绑定了 triggerStatus = "ON_TODO"，
 * 自动触发一轮 Orca 规划/开发派单。
 */
export async function maybeAutoTriggerOrcaForTask(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: {
    targetRepoId?: string;
    baseBranch?: string;
    executionMode?: OrcaExecutionMode;
    acceptanceNotes?: string | null;
    forceStart?: boolean;
  } = {},
): Promise<boolean> {
  if (!(await isOrcaPluginEnabled(client))) return false;
  if (!hasOrcaDispatch(user)) return false;

  const task = await client.task.findUnique({
    where: { id: taskId },
    include: {
      assignee: { select: { id: true, isBot: true, orcaVirtualBot: { select: { botId: true } } } },
      orcaRun: { select: { id: true, status: true } },
    },
  });
  if (!task || !task.projectId || !task.assignee?.isBot || !task.assignee.orcaVirtualBot) return false;
  if (task.orcaRun && ACTIVE_RUN_STATUSES.has(normalizeRunStatus(task.orcaRun.status))) return false;

  const binding = await client.projectOrcaBinding.findFirst({
    where: {
      projectId: task.projectId,
      ...(opts.targetRepoId ? { repoId: opts.targetRepoId } : {}),
    },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
  });
  if (!binding) return false;

  const shouldStart =
    opts.forceStart === true || (binding.triggerStatus === "ON_TODO" && task.status === "TODO");

  await dispatchTaskToOrca(client, user, {
    taskId: task.id,
    targetRepoId: binding.repoId,
    assignedBotId: task.assignee.orcaVirtualBot.botId,
    baseBranch: opts.baseBranch || binding.targetBranch || undefined,
    executionMode: opts.executionMode ?? normalizeExecutionMode(binding.defaultExecutionMode),
    acceptanceNotes: opts.acceptanceNotes ?? undefined,
    startNow: shouldStart,
  });
  return shouldStart;
}

// ── 2. 方案反馈与拍板确认（硬锁死：仅项目管理员/超管 + 任务创建人） ──

const planAnswerSchema = z.object({
  questionId: z.string().min(1).max(64),
  selected: z.array(z.string().max(240)).max(20).default([]),
  note: z.string().trim().max(2000).nullish(),
});

const planActionSchema = z.object({
  answers: z.array(planAnswerSchema).max(30).default([]),
  extraFeedback: z.string().trim().max(4000).nullish(),
});

export type PlanDecisionInput = z.input<typeof planActionSchema>;

async function loadTaskAndRunForApproval(client: DbClient, user: OrcaActor, taskId: string, actionName: string) {
  await assertOrcaPluginEnabled(client);
  const task = await client.task.findUnique({
    where: { id: taskId },
    include: { project: { select: { id: true, code: true, name: true } } },
  });
  if (!task || !(await canViewTask(client, user, task.id))) {
    throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  }
  await assertCanApproveOrMergeOrcaTask(client, user, task, actionName);

  const run = await client.taskOrcaRun.findUnique({
    where: { taskId },
    include: {
      targetRepo: { include: { host: { select: { id: true, nodeId: true, orcaHostId: true } } } },
      assignedBot: { select: { id: true, orcaBotId: true, name: true, agent: true } },
    },
  });
  if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");

  const binding = await client.projectOrcaBinding.findUnique({
    where: { projectId_repoId: { projectId: run.projectId, repoId: run.targetRepoId } },
  });
  return { task, run, binding };
}

function formatAnswersMarkdown(questions: OrcaPlanQuestion[], answers: z.output<typeof planActionSchema>): string {
  const lines: string[] = [];
  const qById = new Map(questions.map((q) => [q.id, q.question]));
  for (const a of answers.answers) {
    const qText = qById.get(a.questionId) ?? a.questionId;
    const picked = a.selected.length ? a.selected.join("、") : "（未勾选选项）";
    lines.push(`- **${qText}**：${picked}${a.note ? `（补充：${a.note}）` : ""}`);
  }
  if (answers.extraFeedback) {
    lines.push("");
    lines.push(`**补充意见**：${answers.extraFeedback}`);
  }
  return lines.join("\n").trim();
}

/** 仅提交回答/修改意见，让 Bot 更新需求规格与实施方案（产出 v2/v3…） */
export async function submitPlanFeedback(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: PlanDecisionInput,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; status: OrcaRunStatus }> {
  const { task, run } = await loadTaskAndRunForApproval(client, user, taskId, "feedbackPlan");
  if (!["AWAITING_APPROVAL", "FAILED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，无法提交方案修订意见`);
  }

  const parsed = planActionSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "反馈参数不正确");
  const cleanAnswers = {
    answers: parsed.data.answers.map((a) => ({
      questionId: a.questionId,
      selected: a.selected.map((s) => redactSecrets(s)),
      note: redactOptional(a.note ?? null),
    })),
    extraFeedback: redactOptional(parsed.data.extraFeedback ?? null),
    submittedById: user.id,
    submittedByName: user.name ?? "负责人",
    submittedAt: new Date().toISOString(),
  };

  const questions = parsePlanQuestionsJson(run.questionsJson);
  const bodyMd = formatAnswersMarkdown(questions, parsed.data) || "请按当前上下文进一步完善方案";
  const now = new Date();
  const statusText = `已提交第 v${Math.max(1, run.currentPlanVersion)} 版方案修订意见，等待 ${run.assignedBot.name} 更新规划…`;

  await client.taskOrcaRun.update({
    where: { id: run.id },
    data: {
      answersJson: JSON.stringify(cleanAnswers),
      status: "QUEUED",
      statusText,
      statusUpdatedAt: now,
      lastError: null,
    },
  });

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "plan_feedback",
      planVersion: run.currentPlanVersion || 1,
      title: `负责人提交方案反馈（针对 v${Math.max(1, run.currentPlanVersion)}）`,
      bodyMarkdown: redactSecrets(bodyMd),
      payloadJson: JSON.stringify(cleanAnswers),
      actorUserId: user.id,
    },
  });

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: run.targetRepo.host.nodeId,
    hostId: run.targetRepo.host.id,
    projectId: run.projectId,
    taskId: task.id,
    commandType: "task.plan_feedback",
    payload: {
      runId: run.id,
      taskId: task.id,
      taskCode: taskCode(task),
      projectId: run.projectId,
      targetRepoId: run.targetRepoId,
      orcaRepoId: run.targetRepo.orcaRepoId,
      repoDisplayName: run.targetRepo.displayName,
      baseBranch: run.baseBranch,
      assignedBotId: run.assignedBotId,
      orcaBotId: run.assignedBot.orcaBotId,
      botName: run.assignedBot.name,
      botAgent: run.assignedBot.agent,
      currentPlanVersion: run.currentPlanVersion,
      planSessionId: run.planSessionId,
      answers: cleanAnswers,
    },
    requestedById: user.id,
    wakeFetch: opts.wakeFetch,
  });

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "feedback_plan",
    detail: `提交任务 ${taskCode(task)} 方案修订意见，请求「${run.assignedBot.name}」更新规划`,
    userId: user.id,
  });

  await publishTaskRunEvent(client, task.id, run.projectId, "QUEUED", statusText);
  return { commandId: cmd.id, status: "QUEUED" };
}

/** 确认方案并拍板派发隔离 Worktree Worker 开始开发（含独立 QA 挑刺开关） */
export async function approvePlanAndDevelop(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: PlanDecisionInput = {},
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; status: OrcaRunStatus }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "approvePlan");
  if (!["AWAITING_APPROVAL", "DRAFT", "FAILED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，无法执行方案拍板`);
  }

  const parsed = planActionSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "拍板参数不正确");

  const hasNewAnswers = parsed.data.answers.length > 0 || !!parsed.data.extraFeedback;
  const cleanAnswers = hasNewAnswers
    ? {
        answers: parsed.data.answers.map((a) => ({
          questionId: a.questionId,
          selected: a.selected.map((s) => redactSecrets(s)),
          note: redactOptional(a.note ?? null),
        })),
        extraFeedback: redactOptional(parsed.data.extraFeedback ?? null),
        submittedById: user.id,
        submittedByName: user.name ?? "负责人",
        submittedAt: new Date().toISOString(),
      }
    : parsePlanAnswersJson(run.answersJson);

  const questions = parsePlanQuestionsJson(run.questionsJson);
  const bodyMd = hasNewAnswers ? formatAnswersMarkdown(questions, parsed.data) : "已确认当前需求规格与实施方案，批准启动编码开发。";
  const now = new Date();
  const enableQaReview = binding?.enableQaReview ?? true;
  const statusText = `方案 v${Math.max(1, run.currentPlanVersion)} 已拍板确认，正在派发隔离 Worktree 开发 Worker…`;

  await client.taskOrcaRun.update({
    where: { id: run.id },
    data: {
      ...(cleanAnswers ? { answersJson: JSON.stringify(cleanAnswers) } : {}),
      status: "QUEUED",
      statusText,
      statusUpdatedAt: now,
      approvedById: user.id,
      approvedAt: now,
      lastError: null,
    },
  });

  // 任务状态推进到进行中（若仍在 TODO）
  if (task.status === "TODO") {
    await client.task.update({ where: { id: task.id }, data: { status: "IN_PROGRESS" } });
  }

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "plan_approved",
      planVersion: run.currentPlanVersion || 1,
      title: `已拍板确认方案 v${Math.max(1, run.currentPlanVersion)}，派发 Worker 开发`,
      bodyMarkdown: redactSecrets(bodyMd),
      payloadJson: cleanAnswers ? JSON.stringify(cleanAnswers) : null,
      actorUserId: user.id,
    },
  });

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: run.targetRepo.host.nodeId,
    hostId: run.targetRepo.host.id,
    projectId: run.projectId,
    taskId: task.id,
    commandType: "task.develop_approved",
    payload: {
      runId: run.id,
      taskId: task.id,
      taskCode: taskCode(task),
      projectId: run.projectId,
      targetRepoId: run.targetRepoId,
      orcaRepoId: run.targetRepo.orcaRepoId,
      repoDisplayName: run.targetRepo.displayName,
      baseBranch: run.baseBranch,
      workBranch: run.workBranch,
      assignedBotId: run.assignedBotId,
      orcaBotId: run.assignedBot.orcaBotId,
      botName: run.assignedBot.name,
      botAgent: run.assignedBot.agent,
      enableQaReview,
      currentPlanVersion: run.currentPlanVersion,
      answers: cleanAnswers,
    },
    requestedById: user.id,
    wakeFetch: opts.wakeFetch,
  });

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "approve_plan",
    detail: `拍板确认任务 ${taskCode(task)} 方案 v${Math.max(1, run.currentPlanVersion)}，派发 Worker 开始开发（独立 QA：${enableQaReview ? "开启" : "关闭"}）`,
    userId: user.id,
  });

  await queueTaskChanged(client, [task.id]);
  await publishTaskRunEvent(client, task.id, run.projectId, "QUEUED", statusText);
  return { commandId: cmd.id, status: "QUEUED" };
}

// ── 3. 多 Bot 专项会诊 / 接力 ──

const consultBotSchema = z.object({
  botId: z.string().min(1, "请选择专职 Bot"),
  prompt: z.string().trim().min(1, "请输入会诊诉求或指令").max(3000, "会诊指令不能超过 3000 字"),
});

export async function requestBotConsult(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: z.input<typeof consultBotSchema>,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; runId: string }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaDispatch(client, user, `bot_consult:${taskId}`);

  const parsed = consultBotSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "会诊参数不正确");

  const task = await client.task.findUnique({
    where: { id: taskId },
    include: { project: { select: { id: true, code: true, name: true } } },
  });
  if (!task || !(await canViewTask(client, user, task.id))) {
    throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  }
  if (!(await canEditTask(client, user, task))) {
    throw new OrcaPluginError(403, "forbidden", "没有编辑该任务的权限，无法呼叫专职 Bot 会诊");
  }
  if (!task.projectId) {
    throw new OrcaPluginError(400, "standalone_not_allowed", "独立任务不支持专职 Bot 会诊，请先归入已绑定开发项目");
  }

  // 严格校验被呼叫的 Bot 必须属于当前项目的 ProjectOrcaBot 白名单
  const projectBot = await client.projectOrcaBot.findUnique({
    where: { projectId_botId: { projectId: task.projectId, botId: parsed.data.botId } },
    include: {
      bot: {
        include: { host: { select: { id: true, nodeId: true, orcaHostId: true } } },
      },
    },
  });
  if (!projectBot) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      `越权拦截：尝试呼叫未挂载到项目 ${task.projectId} 的专职 Bot（${parsed.data.botId}）会诊`,
    );
    throw new OrcaPluginError(403, "bot_not_mounted", "所选专职 Bot 未挂载到当前项目，已拦截跨项目调用");
  }

  let run = await client.taskOrcaRun.findUnique({
    where: { taskId: task.id },
    include: { targetRepo: { select: { id: true, orcaRepoId: true, displayName: true } } },
  });

  if (!run) {
    const primaryBinding = await client.projectOrcaBinding.findFirst({
      where: { projectId: task.projectId },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      include: { repo: { select: { id: true, orcaRepoId: true, displayName: true, defaultBranch: true, currentBranch: true } } },
    });
    if (!primaryBinding) throw new OrcaPluginError(403, "project_not_bound", "该项目尚未绑定 Orca 代码仓库");
    const created = await client.taskOrcaRun.create({
      data: {
        taskId: task.id,
        projectId: task.projectId,
        targetRepoId: primaryBinding.repo.id,
        assignedBotId: projectBot.bot.id,
        baseBranch: primaryBinding.targetBranch || primaryBinding.repo.defaultBranch || primaryBinding.repo.currentBranch || "main",
        executionMode: normalizeExecutionMode(primaryBinding.defaultExecutionMode),
        status: "DRAFT",
        statusText: `已呼叫 @${projectBot.bot.name} 进行专项会诊…`,
        statusUpdatedAt: new Date(),
        triggeredById: user.id,
      },
      include: { targetRepo: { select: { id: true, orcaRepoId: true, displayName: true } } },
    });
    run = created;
  }

  const cleanPrompt = redactSecrets(parsed.data.prompt);
  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "status_note",
      title: `已发起专职 Bot 专项会诊：@${projectBot.bot.name}`,
      bodyMarkdown: cleanPrompt,
      actorUserId: user.id,
      actorBotId: projectBot.bot.id,
      actorBotName: projectBot.bot.name,
    },
  });

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: projectBot.bot.host.nodeId,
    hostId: projectBot.bot.host.id,
    projectId: task.projectId,
    taskId: task.id,
    commandType: "task.bot_consult",
    payload: {
      runId: run.id,
      taskId: task.id,
      taskCode: taskCode(task),
      projectId: task.projectId,
      targetRepoId: run.targetRepoId,
      orcaRepoId: run.targetRepo.orcaRepoId,
      repoDisplayName: run.targetRepo.displayName,
      baseBranch: run.baseBranch,
      workBranch: run.workBranch,
      prUrl: run.prUrl,
      prNumber: run.prNumber,
      consultBotId: projectBot.bot.id,
      orcaBotId: projectBot.bot.orcaBotId,
      botName: projectBot.bot.name,
      botRoleTag: normalizeBotRoleTag(projectBot.bot.roleTag),
      botAgent: projectBot.bot.agent,
      prompt: cleanPrompt,
      triggerKind: "manual_consult",
    },
    requestedById: user.id,
    wakeFetch: opts.wakeFetch,
  });

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "bot_consult",
    detail: `在任务 ${taskCode(task)} 呼叫专职 Bot「${projectBot.bot.name}」开展专项会诊`,
    userId: user.id,
  });

  await publishTaskRunEvent(client, task.id, run.projectId, run.status, `正在等待 @${projectBot.bot.name} 回写专项会诊报告…`);
  return { commandId: cmd.id, runId: run.id };
}

// ── 4. PR 打回修改 / 委托合并 + 自动清理 Worktree / 中止 / 重试 ──

const requestChangesSchema = z.object({
  feedback: z.string().trim().min(1, "请填写具体的修改要求").max(4000, "修改意见不能超过 4000 字"),
});

export async function requestChangesOnPr(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: z.input<typeof requestChangesSchema>,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; status: OrcaRunStatus }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "requestChangesPr");
  if (!["PR_READY", "FAILED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，无法打回 PR 修改`);
  }

  const parsed = requestChangesSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "请填写修改要求");
  const cleanFeedback = redactSecrets(parsed.data.feedback);
  const now = new Date();
  const statusText = "已打回修改，正在唤醒原开发 Worktree 增量更新 PR…";

  await client.taskOrcaRun.update({
    where: { id: run.id },
    data: {
      status: "CHANGES_REQUESTED",
      statusText,
      statusUpdatedAt: now,
      lastError: null,
    },
  });

  if (task.status === "REVIEW" || task.status === "DONE") {
    await client.task.update({ where: { id: task.id }, data: { status: "IN_PROGRESS", completedAt: null } });
  }

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "changes_requested",
      title: `打回 PR 修改${run.prNumber ? `（PR #${run.prNumber}）` : ""}`,
      bodyMarkdown: cleanFeedback,
      actorUserId: user.id,
    },
  });

  await client.comment.create({
    data: {
      targetType: "task",
      targetId: task.id,
      authorId: user.id,
      content: `**[Orca PR 打回修改]**\n\n${cleanFeedback}`,
    },
  });

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: run.targetRepo.host.nodeId,
    hostId: run.targetRepo.host.id,
    projectId: run.projectId,
    taskId: task.id,
    commandType: "task.changes_requested",
    payload: {
      runId: run.id,
      taskId: task.id,
      taskCode: taskCode(task),
      projectId: run.projectId,
      targetRepoId: run.targetRepoId,
      orcaRepoId: run.targetRepo.orcaRepoId,
      repoDisplayName: run.targetRepo.displayName,
      baseBranch: run.baseBranch,
      workBranch: run.workBranch,
      prNumber: run.prNumber,
      prUrl: run.prUrl,
      remoteDispatchId: run.remoteDispatchId,
      remoteWorktreeRef: run.remoteWorktreeRef,
      assignedBotId: run.assignedBotId,
      orcaBotId: run.assignedBot.orcaBotId,
      botName: run.assignedBot.name,
      botAgent: run.assignedBot.agent,
      enableQaReview: binding?.enableQaReview ?? true,
      feedback: cleanFeedback,
    },
    requestedById: user.id,
    wakeFetch: opts.wakeFetch,
  });

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "request_changes_pr",
    detail: `打回任务 ${taskCode(task)} 的 PR 修改并唤醒原工作区增量更新`,
    userId: user.id,
  });

  await queueTaskChanged(client, [task.id]);
  await publishTaskRunEvent(client, task.id, run.projectId, "CHANGES_REQUESTED", statusText);
  return { commandId: cmd.id, status: "CHANGES_REQUESTED" };
}

const mergePrSchema = z.object({
  strategy: z.enum(ORCA_MERGE_STRATEGIES).default("squash"),
});

export async function requestMergePr(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: z.input<typeof mergePrSchema> = {},
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; status: OrcaRunStatus; strategy: OrcaMergeStrategy }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "requestMergePr");
  if (!["PR_READY", "FAILED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，需 PR 就绪后才能委托合并`);
  }
  if (!run.workBranch && !run.prUrl && !run.prNumber) {
    throw new OrcaPluginError(400, "missing_pr", "尚未回写特性分支或 PR 信息，无法执行合并");
  }

  const parsed = mergePrSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", "合并策略不合法");
  const strategy = parsed.data.strategy;
  const now = new Date();
  const statusText = `已委托 Orca 执行 ${strategy} 合并并自动清理本地临时 Worktree…`;

  await client.taskOrcaRun.update({
    where: { id: run.id },
    data: {
      status: "MERGING",
      mergeStrategy: strategy,
      statusText,
      statusUpdatedAt: now,
      lastError: null,
    },
  });

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "merge_requested",
      title: `委托 Orca 合并 PR${run.prNumber ? ` #${run.prNumber}` : ""}（${strategy}）并回收 Worktree`,
      actorUserId: user.id,
    },
  });

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: run.targetRepo.host.nodeId,
    hostId: run.targetRepo.host.id,
    projectId: run.projectId,
    taskId: task.id,
    commandType: "task.merge_requested",
    payload: {
      runId: run.id,
      taskId: task.id,
      taskCode: taskCode(task),
      projectId: run.projectId,
      targetRepoId: run.targetRepoId,
      orcaRepoId: run.targetRepo.orcaRepoId,
      repoDisplayName: run.targetRepo.displayName,
      baseBranch: run.baseBranch,
      workBranch: run.workBranch,
      prNumber: run.prNumber,
      prUrl: run.prUrl,
      mergeStrategy: strategy,
      syncDualRemotes: binding?.syncDualRemotes ?? false,
      remoteWorktreeRef: run.remoteWorktreeRef,
      remoteDispatchId: run.remoteDispatchId,
    },
    requestedById: user.id,
    wakeFetch: opts.wakeFetch,
  });

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "request_merge_pr",
    detail: `委托 Orca 合并任务 ${taskCode(task)} 的 PR（策略 ${strategy}，合并后自动清理临时 Worktree）`,
    userId: user.id,
  });

  await publishTaskRunEvent(client, task.id, run.projectId, "MERGING", statusText);
  return { commandId: cmd.id, status: "MERGING", strategy };
}

export async function cancelOrcaRun(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ status: OrcaRunStatus }> {
  const { task, run } = await loadTaskAndRunForApproval(client, user, taskId, "cancelOrcaRun");
  if (run.status === "MERGED") {
    throw new OrcaPluginError(409, "already_merged", "该任务 PR 已合并完成，无法中止");
  }

  const now = new Date();
  await client.orcaCommand.updateMany({
    where: { taskId: task.id, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } },
    data: { status: "CANCELED", completedAt: now, errorMessage: "操作者手动中止" },
  });

  if (run.remoteDispatchId) {
    await enqueueOrcaCommand(client, {
      nodeId: run.targetRepo.host.nodeId,
      hostId: run.targetRepo.host.id,
      projectId: run.projectId,
      taskId: task.id,
      commandType: "task.cancel_requested",
      payload: {
        runId: run.id,
        taskId: task.id,
        remoteDispatchId: run.remoteDispatchId,
        remoteWorktreeRef: run.remoteWorktreeRef,
      },
      requestedById: user.id,
      wakeFetch: opts.wakeFetch,
    }).catch(() => {});
  }

  const statusText = "研发流程已中止";
  await client.taskOrcaRun.update({
    where: { id: run.id },
    data: { status: "CANCELED", statusText, statusUpdatedAt: now },
  });

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "canceled",
      title: "已中止 Orca 自动研发流程",
      actorUserId: user.id,
    },
  });

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "cancel_run",
    detail: `中止任务 ${taskCode(task)} 的 Orca 自动研发流程`,
    userId: user.id,
  });

  await publishTaskRunEvent(client, task.id, run.projectId, "CANCELED", statusText);
  return { status: "CANCELED" };
}

/** 失败或已中止后一键重试（重新触发规划或开发） */
export async function retryOrcaRun(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string | null; status: OrcaRunStatus }> {
  await assertOrcaPluginEnabled(client);
  const run = await client.taskOrcaRun.findUnique({ where: { taskId } });
  if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
  if (!["FAILED", "CANCELED", "DRAFT"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", "仅失败、已中止或待触发状态支持重试");
  }

  if (run.approvedAt && run.currentPlanVersion > 0) {
    const res = await approvePlanAndDevelop(client, user, taskId, {}, opts);
    return { commandId: res.commandId, status: res.status };
  }
  const res = await dispatchTaskToOrca(
    client,
    user,
    {
      taskId,
      targetRepoId: run.targetRepoId,
      assignedBotId: run.assignedBotId,
      baseBranch: run.baseBranch,
      executionMode: normalizeExecutionMode(run.executionMode),
      acceptanceNotes: run.acceptanceNotes,
      includeDocsAndAttachments: run.includeDocsAndAttachments,
      startNow: true,
    },
    opts,
  );
  return { commandId: res.commandId, status: res.status };
}

// ── 5. 任务富上下文安全拉取（Bridge 专用，严防越权套取机密云文档） ──

export type BridgeTaskDocContext =
  | { docId: string; skipped: "no_access" | "not_found" }
  | { docId: string; title: string; kind: string; markdown: string; truncated: boolean };

export type BridgeTaskContextDTO = {
  taskId: string;
  taskCode: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  acceptanceNotes: string | null;
  targetRepo: { id: string; orcaRepoId: string; displayName: string; baseBranch: string };
  assignedBot: { id: string; orcaBotId: string; name: string; roleTag: string; specialty: string | null };
  currentPlanVersion: number;
  refinedSpecMarkdown: string | null;
  planMarkdown: string | null;
  questions: OrcaPlanQuestion[];
  answers: ReturnType<typeof parsePlanAnswersJson>;
  comments: { id: string; authorName: string; content: string; createdAt: string }[];
  docs: BridgeTaskDocContext[];
  attachments: {
    id: string;
    kind: string;
    fileName: string;
    mimeType: string;
    size: number;
    downloadPath: string;
  }[];
};

async function assertBridgeNodeCanAccessTaskRun(
  client: DbClient,
  node: { id: string },
  taskId: string,
) {
  await assertOrcaPluginEnabled(client);
  const run = await client.taskOrcaRun.findUnique({
    where: { taskId },
    include: {
      task: {
        include: {
          project: { select: { id: true, code: true, name: true } },
        },
      },
      targetRepo: {
        include: { host: { select: { id: true, nodeId: true } } },
      },
      assignedBot: {
        include: { host: { select: { id: true, nodeId: true } } },
      },
    },
  });
  if (!run || !run.task.project) {
    throw new OrcaPluginError(404, "not_found", "未找到该任务的活跃 Orca 研发流程");
  }
  const nodeAllowed =
    run.targetRepo.host.nodeId === node.id ||
    run.assignedBot.host.nodeId === node.id ||
    (await client.orcaCommand.count({ where: { taskId, nodeId: node.id } })) > 0;
  if (!nodeAllowed) {
    throw new OrcaPluginError(403, "forbidden", "当前 Bridge 节点无权访问该任务上下文");
  }
  return run;
}

export async function buildBridgeTaskContext(
  client: DbClient,
  node: { id: string },
  taskId: string,
): Promise<BridgeTaskContextDTO> {
  const run = await assertBridgeNodeCanAccessTaskRun(client, node, taskId);
  const task = run.task;

  const [comments, rawAttachments] = await Promise.all([
    client.comment.findMany({
      where: { targetType: "task", targetId: task.id },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: { author: { select: { name: true } } },
    }),
    run.includeDocsAndAttachments
      ? client.taskAttachment.findMany({
          where: { taskId: task.id },
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        })
      : Promise.resolve([]),
  ]);

  // 收集显式关联云文档 + 任务描述中的站内 /docs/<id> 链接
  const docIds = new Set<string>();
  if (run.includeDocsAndAttachments) {
    for (const att of rawAttachments) {
      if (att.kind === "DOC" && att.docId) docIds.add(att.docId);
    }
    if (task.description) {
      for (const seg of splitDocLinks(task.description)) {
        if (seg.type === "doc") docIds.add(seg.docId);
      }
    }
  }

  // 安全铁律：必须以触发人/任务报告人的真实云文档权限逐篇校验 getDocAccess().canRead
  const permissionUserId = run.triggeredById || task.reporterId;
  const docUser = await loadDocUser(permissionUserId, client);

  const docs: BridgeTaskDocContext[] = [];
  for (const docId of docIds) {
    if (!docUser) {
      docs.push({ docId, skipped: "no_access" });
      continue;
    }
    const access = await getDocAccess(docUser, docId, client);
    if (!access || access.doc.deletedAt || !access.canRead || access.doc.kind === "row") {
      // 严禁泄露无权文档标题或任何正文
      docs.push({ docId, skipped: "no_access" });
      continue;
    }
    let body = "";
    if (access.doc.kind === "file") {
      body = access.doc.text || "";
    } else {
      try {
        body = docToMarkdown(parseContent(access.doc.content), { title: access.doc.title });
      } catch {
        body = extractText(parseContent(access.doc.content));
      }
    }
    const clean = redactSecrets(body);
    const truncated = clean.length > MAX_DOC_CONTENT_CHARS;
    docs.push({
      docId,
      title: redactSecrets(access.doc.title || "无标题文档"),
      kind: access.doc.kind,
      markdown: truncated ? clean.slice(0, MAX_DOC_CONTENT_CHARS) + "\n\n…（正文已按 20KB 上限截断）" : clean,
      truncated,
    });
  }

  const attachments = rawAttachments
    .filter((a) => a.kind === "UPLOAD" || a.kind === "IM_FILE")
    .map((a) => ({
      id: a.id,
      kind: a.kind,
      fileName: redactSecrets(a.fileName),
      mimeType: a.mimeType,
      size: a.size,
      downloadPath: `/api/orca/bridge/tasks/${encodeURIComponent(task.id)}/attachments/${encodeURIComponent(a.id)}`,
    }));

  return {
    taskId: task.id,
    taskCode: taskCode(task),
    projectId: task.project!.id,
    projectCode: task.project!.code,
    projectName: task.project!.name,
    title: redactSecrets(task.title),
    description: redactOptional(task.description),
    status: task.status,
    priority: task.priority,
    acceptanceNotes: redactOptional(run.acceptanceNotes),
    targetRepo: {
      id: run.targetRepo.id,
      orcaRepoId: run.targetRepo.orcaRepoId,
      displayName: run.targetRepo.displayName,
      baseBranch: run.baseBranch,
    },
    assignedBot: {
      id: run.assignedBot.id,
      orcaBotId: run.assignedBot.orcaBotId,
      name: run.assignedBot.name,
      roleTag: normalizeBotRoleTag(run.assignedBot.roleTag),
      specialty: redactOptional(run.assignedBot.specialty),
    },
    currentPlanVersion: run.currentPlanVersion,
    refinedSpecMarkdown: redactOptional(run.refinedSpecMarkdown),
    planMarkdown: redactOptional(run.planMarkdown),
    questions: parsePlanQuestionsJson(run.questionsJson),
    answers: parsePlanAnswersJson(run.answersJson),
    comments: comments.reverse().map((c) => ({
      id: c.id,
      authorName: c.author.name,
      content: redactSecrets(c.content).slice(0, 4000),
      createdAt: c.createdAt.toISOString(),
    })),
    docs,
    attachments,
  };
}

/** Bridge 任务作用域附件下载（仅限本节点有活跃 TaskOrcaRun 的任务所属附件） */
export async function streamBridgeTaskAttachment(
  client: DbClient,
  node: { id: string },
  taskId: string,
  attachmentId: string,
): Promise<Response> {
  await assertBridgeNodeCanAccessTaskRun(client, node, taskId);
  const att = await client.taskAttachment.findFirst({ where: { id: attachmentId, taskId } });
  if (!att || (att.kind !== "UPLOAD" && att.kind !== "IM_FILE")) {
    throw new OrcaPluginError(404, "not_found", "任务附件不存在");
  }

  const headers: Record<string, string> = {
    "Content-Type": att.mimeType || "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(att.fileName)}`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };

  if (att.kind === "UPLOAD") {
    if (!att.storagePath) throw new OrcaPluginError(404, "missing_file", "附件物理文件缺失");
    const fullPath = resolveTaskUploadPath(att.storagePath);
    const st = await stat(fullPath).catch(() => null);
    if (!st) throw new OrcaPluginError(404, "missing_file", "附件物理文件缺失");
    headers["Content-Length"] = String(st.size);
    const body = Readable.toWeb(createReadStream(fullPath)) as ReadableStream<Uint8Array>;
    return new Response(body, { status: 200, headers });
  }

  if (!att.imAttachmentId) throw new OrcaPluginError(404, "missing_file", "聊天附件不存在");
  const imAtt = await client.attachment.findUnique({ where: { id: att.imAttachmentId }, select: { key: true } });
  if (!imAtt) throw new OrcaPluginError(404, "missing_file", "聊天附件不存在");
  const obj = await getStorage().get(imAtt.key);
  if (!obj) throw new OrcaPluginError(404, "missing_file", "聊天附件文件缺失");
  headers["Content-Length"] = String(obj.data.byteLength);
  return new Response(obj.data as Uint8Array<ArrayBuffer>, { status: 200, headers });
}

// ── 6. Bridge 进度 / 完成 / 失败回写处理（全字段纵深脱敏 + 状态联动） ──

const TASK_PROGRESS_STATUSES = new Set<OrcaRunStatus>([
  "PLANNING",
  "DEVELOPING",
  "QA_REVIEWING",
  "MERGING",
  "QUEUED",
]);

function sanitizeCommits(raw: unknown): OrcaCommit[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof x.sha === "string")
    .slice(0, 20)
    .map((x) => {
      const sha = String(x.sha).trim().slice(0, 64);
      return {
        sha,
        shortSha: typeof x.shortSha === "string" && x.shortSha ? x.shortSha.slice(0, 12) : sha.slice(0, 7),
        message: redactSecrets(typeof x.message === "string" ? x.message : "").slice(0, 400),
        author: typeof x.author === "string" ? redactSecrets(x.author).slice(0, 100) : null,
        committedAt: typeof x.committedAt === "string" ? x.committedAt.slice(0, 60) : null,
      };
    });
}

function sanitizeQuestions(raw: unknown): OrcaPlanQuestion[] {
  return parsePlanQuestionsJson(typeof raw === "string" ? raw : JSON.stringify(raw ?? []));
}

function sanitizeBranch(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().replace(/^refs\/heads\//, "");
  if (!clean || looksLikeHostPath(clean)) return null;
  return redactSecrets(clean).slice(0, 200);
}

export async function handleTaskCommandProgress(
  client: DbClient,
  cmd: {
    id: string;
    taskId: string | null;
    projectId: string | null;
    commandType: string;
    host: { id: string; hostKey: string } | null;
  },
  input: {
    phaseStatus?: string;
    statusText?: string | null;
    workBranch?: string | null;
    remoteDispatchId?: string | null;
    remoteWorktreeRef?: string | null;
    session?: IncrementalSessionPayload | null;
  },
) {
  if (!cmd.taskId) return;
  const run = await client.taskOrcaRun.findUnique({ where: { taskId: cmd.taskId } });
  if (!run) return;

  let syncedSessionId: string | null = null;
  if (input.session && cmd.host) {
    const upserted = await upsertIncrementalSession(client, cmd.host, {
      ...input.session,
      repoId: run.targetRepoId,
      sharedProjectId: run.projectId,
    });
    syncedSessionId = upserted.id;
  }

  const nextStatus =
    input.phaseStatus && TASK_PROGRESS_STATUSES.has(input.phaseStatus as OrcaRunStatus)
      ? (input.phaseStatus as OrcaRunStatus)
      : run.status === "QUEUED" || run.status === "CHANGES_REQUESTED"
        ? cmd.commandType === "task.plan_requested" || cmd.commandType === "task.plan_feedback"
          ? "PLANNING"
          : cmd.commandType === "task.merge_requested"
            ? "MERGING"
            : "DEVELOPING"
        : normalizeRunStatus(run.status);

  const cleanText = redactOptional(input.statusText?.trim() || null)?.slice(0, 300) ?? run.statusText;
  const cleanBranch = sanitizeBranch(input.workBranch);

  const sessionPatch: Record<string, string> = {};
  if (syncedSessionId) {
    if (nextStatus === "PLANNING") sessionPatch.planSessionId = syncedSessionId;
    else if (nextStatus === "QA_REVIEWING") sessionPatch.qaSessionId = syncedSessionId;
    else sessionPatch.devSessionId = syncedSessionId;
  }

  await client.taskOrcaRun.update({
    where: { id: run.id },
    data: {
      status: nextStatus,
      statusText: cleanText,
      statusUpdatedAt: new Date(),
      ...(cleanBranch ? { workBranch: cleanBranch } : {}),
      ...(typeof input.remoteDispatchId === "string" && input.remoteDispatchId.trim()
        ? { remoteDispatchId: input.remoteDispatchId.trim().slice(0, 120) }
        : {}),
      ...(typeof input.remoteWorktreeRef === "string" && input.remoteWorktreeRef.trim()
        ? { remoteWorktreeRef: input.remoteWorktreeRef.trim().slice(0, 500) }
        : {}),
      ...sessionPatch,
    },
  });

  await publishTaskRunEvent(client, run.taskId, run.projectId, nextStatus, cleanText);
}

export async function handleTaskCommandComplete(
  client: DbClient,
  cmd: {
    id: string;
    taskId: string | null;
    projectId: string | null;
    commandType: string;
    payloadJson: string;
    requestedById: string | null;
    host: { id: string; hostKey: string } | null;
  },
  rawResult: Record<string, unknown>,
  opts: { wakeFetch?: typeof fetch } = {},
) {
  if (!cmd.taskId) return;
  const run = await client.taskOrcaRun.findUnique({
    where: { taskId: cmd.taskId },
    include: {
      task: { include: { project: { select: { id: true, code: true, name: true } } } },
      targetRepo: { select: { id: true, orcaRepoId: true, displayName: true } },
      assignedBot: { select: { id: true, name: true, roleTag: true, virtualUser: { select: { userId: true } } } },
    },
  });
  if (!run) return;

  const task = run.task;
  const now = new Date();
  let syncedSessionId: string | null = null;
  const rawSession = rawResult.session as IncrementalSessionPayload | null | undefined;
  if (rawSession && typeof rawSession === "object" && typeof rawSession.orcaSessionId === "string" && cmd.host) {
    const upserted = await upsertIncrementalSession(client, cmd.host, {
      ...rawSession,
      repoId: run.targetRepoId,
      sharedProjectId: run.projectId,
    });
    syncedSessionId = upserted.id;
  }

  // 1) 规划完成（task.plan_requested / task.plan_feedback）
  if (cmd.commandType === "task.plan_requested" || cmd.commandType === "task.plan_feedback") {
    const nextVersion = run.currentPlanVersion + 1;
    const refinedSpec = redactOptional(typeof rawResult.refinedSpecMarkdown === "string" ? rawResult.refinedSpecMarkdown : null);
    const planMd = redactOptional(typeof rawResult.planMarkdown === "string" ? rawResult.planMarkdown : null);
    const questions = sanitizeQuestions(rawResult.questions);
    const statusText = `方案 v${nextVersion} 已回写 OA，等待项目管理员或任务创建人拍板确认`;

    await client.taskOrcaRun.update({
      where: { id: run.id },
      data: {
        status: "AWAITING_APPROVAL",
        statusText,
        statusUpdatedAt: now,
        currentPlanVersion: nextVersion,
        refinedSpecMarkdown: refinedSpec ?? run.refinedSpecMarkdown,
        planMarkdown: planMd ?? run.planMarkdown,
        questionsJson: JSON.stringify(questions),
        lastError: null,
        ...(syncedSessionId ? { planSessionId: syncedSessionId } : {}),
      },
    });

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "plan_revision",
        planVersion: nextVersion,
        title: `${run.assignedBot.name} 完成需求完善与方案规划（v${nextVersion}）`,
        bodyMarkdown: planMd ?? refinedSpec,
        payloadJson: JSON.stringify({
          refinedSpecMarkdown: refinedSpec,
          planMarkdown: planMd,
          questions,
        }),
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
        relatedSessionId: syncedSessionId,
      },
    });

    await notify(client, {
      userIds: [task.reporterId, run.triggeredById].filter((x): x is string => !!x),
      actorId: null,
      type: "task",
      title: `Orca 方案 v${nextVersion} 已就绪：请拍板任务「${task.title}」`,
      body: questions.length ? `含 ${questions.length} 个待拍板决策问题` : "点击进入任务确认实施方案并派发开发 Worker",
      link: getTaskHref(task),
    });

    await publishTaskRunEvent(client, task.id, run.projectId, "AWAITING_APPROVAL", statusText);
    return;
  }

  // 2) 专职 Bot 专项会诊 / 合并后接力完成（task.bot_consult）
  if (cmd.commandType === "task.bot_consult") {
    const payload = safeJsonObject(cmd.payloadJson) ?? {};
    const botId = typeof payload.consultBotId === "string" ? payload.consultBotId : run.assignedBotId;
    const botName = typeof payload.botName === "string" ? payload.botName : run.assignedBot.name;
    const botRoleTag = typeof payload.botRoleTag === "string" ? payload.botRoleTag : "general";
    const isPostMerge = payload.triggerKind === "post_merge_relay";
    const reportMd = redactSecrets(
      typeof rawResult.reportMarkdown === "string"
        ? rawResult.reportMarkdown
        : typeof rawResult.summary === "string"
          ? rawResult.summary
          : "专项会诊已完成。",
    );
    const title = isPostMerge ? `合并后专职接力报告 · @${botName}` : `专职 Bot 专项会诊报告 · @${botName}`;

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "bot_consult",
        title,
        bodyMarkdown: reportMd,
        payloadJson: JSON.stringify({
          botId,
          botName,
          roleTag: botRoleTag,
          triggerKind: payload.triggerKind ?? "manual_consult",
          prompt: typeof payload.prompt === "string" ? redactSecrets(payload.prompt) : null,
        }),
        actorBotId: botId,
        actorBotName: botName,
        relatedSessionId: syncedSessionId,
      },
    });

    const consultBot = await client.orcaBot.findUnique({ where: { id: botId }, select: { id: true, name: true, roleTag: true } });
    const vu = consultBot ? await ensureOrcaBotVirtualUser(client, consultBot) : null;
    if (vu) {
      await client.comment.create({
        data: {
          targetType: "task",
          targetId: task.id,
          authorId: vu.userId,
          content: `**${title}**\n\n${reportMd.slice(0, 18_000)}`,
        },
      });
    }

    await client.taskOrcaRun.update({
      where: { id: run.id },
      data: {
        statusText: `${title} 已回写`,
        statusUpdatedAt: now,
      },
    });

    await publishTaskRunEvent(client, task.id, run.projectId, run.status, `${title} 已回写`);
    return;
  }

  // 3) 开发 + 独立 QA + PR 回写完成（task.develop_approved / task.direct_develop / task.changes_requested）
  if (
    cmd.commandType === "task.develop_approved" ||
    cmd.commandType === "task.direct_develop" ||
    cmd.commandType === "task.changes_requested"
  ) {
    const workBranch = sanitizeBranch(rawResult.workBranch) ?? run.workBranch;
    const commits = sanitizeCommits(rawResult.commits);
    const prNumber = typeof rawResult.prNumber === "number" && Number.isInteger(rawResult.prNumber) ? rawResult.prNumber : run.prNumber;
    const prUrl = safeExternalWebUrl(typeof rawResult.prUrl === "string" ? rawResult.prUrl : null) ?? run.prUrl;
    const prState = typeof rawResult.prState === "string" ? rawResult.prState.toUpperCase().slice(0, 20) : "OPEN";
    const testSummary = redactOptional(typeof rawResult.testSummary === "string" ? rawResult.testSummary : null) ?? run.testSummary;
    const qaVerdict =
      rawResult.qaVerdict === "PASS" || rawResult.qaVerdict === "SKIPPED" || rawResult.qaVerdict === "FIXED_AFTER_BLOCK"
        ? rawResult.qaVerdict
        : run.qaVerdict;
    const qaSummary = redactOptional(typeof rawResult.qaSummary === "string" ? rawResult.qaSummary : null) ?? run.qaSummary;
    const remoteDispatchId =
      typeof rawResult.remoteDispatchId === "string" && rawResult.remoteDispatchId.trim()
        ? rawResult.remoteDispatchId.trim().slice(0, 120)
        : run.remoteDispatchId;
    const remoteWorktreeRef =
      typeof rawResult.remoteWorktreeRef === "string" && rawResult.remoteWorktreeRef.trim()
        ? rawResult.remoteWorktreeRef.trim().slice(0, 500)
        : run.remoteWorktreeRef;

    let qaSessionId = run.qaSessionId;
    const rawQaSession = rawResult.qaSession as IncrementalSessionPayload | null | undefined;
    if (rawQaSession && typeof rawQaSession === "object" && typeof rawQaSession.orcaSessionId === "string" && cmd.host) {
      const qaUpserted = await upsertIncrementalSession(client, cmd.host, {
        ...rawQaSession,
        repoId: run.targetRepoId,
        sharedProjectId: run.projectId,
      });
      qaSessionId = qaUpserted.id;
    }

    const isUpdate = cmd.commandType === "task.changes_requested";
    const statusText = isUpdate
      ? `PR${prNumber ? ` #${prNumber}` : ""} 已按修改意见增量更新并通过复核，等待验收合并`
      : `开发与核验完成，PR${prNumber ? ` #${prNumber}` : ""} 已回写，等待评审接受或打回`;

    await client.taskOrcaRun.update({
      where: { id: run.id },
      data: {
        status: "PR_READY",
        statusText,
        statusUpdatedAt: now,
        workBranch,
        commitShasJson: JSON.stringify(commits.length ? commits : parseCommitsJson(run.commitShasJson)),
        prNumber,
        prUrl,
        prState,
        testSummary,
        qaVerdict,
        qaSummary,
        remoteDispatchId,
        remoteWorktreeRef,
        lastError: null,
        ...(syncedSessionId ? { devSessionId: syncedSessionId } : {}),
        ...(qaSessionId ? { qaSessionId } : {}),
      },
    });

    // 任务状态自动推进至 REVIEW（待验收）
    if (task.status !== "REVIEW" && task.status !== "DONE") {
      await client.task.update({ where: { id: task.id }, data: { status: "REVIEW" } });
    }

    // 在任务评论区自动插入格式清晰的 PR 交付评论卡片
    const commitLines = commits.slice(0, 5).map((c) => `- \`${c.shortSha}\` ${c.message}`).join("\n");
    const prCommentLines = [
      `### ${isUpdate ? "Orca PR 增量更新就绪" : "Orca 研发交付 · PR 已就绪"}`,
      "",
      `- **目标仓库**：\`${run.targetRepo.displayName}\`${workBranch ? ` · 分支 \`${workBranch}\` → \`${run.baseBranch}\`` : ""}`,
      ...(prUrl ? [`- **Pull Request**：${prNumber ? `[PR #${prNumber}](${prUrl})` : `[查看 / 创建 PR](${prUrl})`}（${prState}）`] : []),
      ...(testSummary ? [`- **自动化测试**：${testSummary}`] : []),
      ...(qaVerdict ? [`- **独立 QA 复核**：${qaVerdict}${qaSummary ? ` — ${qaSummary}` : ""}`] : []),
      ...(commitLines ? ["", "**最新提交**：", commitLines] : []),
    ];
    const prCommentMd = redactSecrets(prCommentLines.join("\n"));

    const vu = await ensureOrcaBotVirtualUser(client, run.assignedBot);
    await client.comment.create({
      data: {
        targetType: "task",
        targetId: task.id,
        authorId: vu.userId,
        content: prCommentMd,
      },
    });

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "pr_ready",
        title: isUpdate ? `PR${prNumber ? ` #${prNumber}` : ""} 增量修改完成` : `研发完成并回写 PR${prNumber ? ` #${prNumber}` : ""}`,
        bodyMarkdown: prCommentMd,
        payloadJson: JSON.stringify(redactJsonValue({ workBranch, prNumber, prUrl, prState, qaVerdict, commits })),
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
        relatedSessionId: syncedSessionId,
      },
    });

    await notify(client, {
      userIds: [task.reporterId, run.approvedById, run.triggeredById].filter((x): x is string => !!x),
      actorId: null,
      type: "task",
      title: `PR${prNumber ? ` #${prNumber}` : ""} 已就绪：请验收任务「${task.title}」`,
      body: testSummary || "进入任务详情审查 PR、打回修改或一键委托 Orca 合并",
      link: getTaskHref(task),
    });

    await queueTaskChanged(client, [task.id]);
    await publishTaskRunEvent(client, task.id, run.projectId, "PR_READY", statusText);
    return;
  }

  // 4) 委托合并与自动清理 Worktree 完成（task.merge_requested）
  if (cmd.commandType === "task.merge_requested") {
    const mergeCommitSha =
      typeof rawResult.mergeCommitSha === "string" && rawResult.mergeCommitSha.trim()
        ? redactSecrets(rawResult.mergeCommitSha.trim()).slice(0, 64)
        : null;
    const worktreeCleaned = rawResult.worktreeCleaned === true;
    const dualSynced = rawResult.dualRemotesSynced === true;
    const summaryNote = redactOptional(typeof rawResult.summary === "string" ? rawResult.summary : null);
    const statusText = `PR 已合入 \`${run.baseBranch}\`${mergeCommitSha ? `（${mergeCommitSha.slice(0, 7)}）` : ""}${worktreeCleaned ? "，临时 Worktree 已自动清理" : ""}`;

    await client.taskOrcaRun.update({
      where: { id: run.id },
      data: {
        status: "MERGED",
        statusText,
        statusUpdatedAt: now,
        prState: "MERGED",
        mergeCommitSha,
        worktreeCleaned,
        mergedById: cmd.requestedById ?? run.mergedById,
        mergedAt: now,
        lastError: null,
      },
    });

    // 任务自动流转为 DONE（已完成）
    await client.task.update({
      where: { id: task.id },
      data: { status: "DONE", completedAt: now },
    });

    const mergeMd = [
      `### Orca PR 已合并并完成收尾`,
      "",
      `- **合入分支**：\`${run.workBranch ?? "feature"}\` → \`${run.baseBranch}\`（策略：\`${run.mergeStrategy ?? "squash"}\`）`,
      ...(mergeCommitSha ? [`- **合并提交**：\`${mergeCommitSha}\``] : []),
      `- **临时 Worktree 回收**：${worktreeCleaned ? "已自动清理" : "未检测到需清理的临时工作区"}`,
      ...(dualSynced ? [`- **双远端同步**：已同步推送至全部配置远端`] : []),
      ...(summaryNote ? ["", summaryNote] : []),
    ].join("\n");

    const vu = await ensureOrcaBotVirtualUser(client, run.assignedBot);
    await client.comment.create({
      data: {
        targetType: "task",
        targetId: task.id,
        authorId: vu.userId,
        content: mergeMd,
      },
    });

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "merged",
        title: `PR${run.prNumber ? ` #${run.prNumber}` : ""} 已合入并自动流转任务为「已完成」`,
        bodyMarkdown: mergeMd,
        payloadJson: JSON.stringify({ mergeCommitSha, worktreeCleaned, dualRemotesSynced: dualSynced }),
        actorUserId: cmd.requestedById,
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
      },
    });

    await audit(client, {
      entityType: "orca_task_run",
      entityId: task.id,
      action: "merged",
      detail: `任务 ${taskCode(task)} PR 已合并（commit ${mergeCommitSha?.slice(0, 7) ?? "—"}，Worktree 清理：${worktreeCleaned ? "是" : "否"}），任务已自动标记为已完成`,
      userId: cmd.requestedById,
    });

    // 若项目绑定配置了 autoPostMergeBotId，自动入队合并后专职 Bot 巡检/接力（如「文档维护」/「发行说明」）
    const binding = await client.projectOrcaBinding.findUnique({
      where: { projectId_repoId: { projectId: run.projectId, repoId: run.targetRepoId } },
      select: { autoPostMergeBotId: true },
    });
    if (binding?.autoPostMergeBotId) {
      const postBotRel = await client.projectOrcaBot.findUnique({
        where: { projectId_botId: { projectId: run.projectId, botId: binding.autoPostMergeBotId } },
        include: { bot: { include: { host: { select: { id: true, nodeId: true } } } } },
      });
      if (postBotRel && !postBotRel.bot.paused) {
        const relayBot = postBotRel.bot;
        await enqueueOrcaCommand(client, {
          nodeId: relayBot.host.nodeId,
          hostId: relayBot.host.id,
          projectId: run.projectId,
          taskId: task.id,
          commandType: "task.bot_consult",
          payload: {
            runId: run.id,
            taskId: task.id,
            taskCode: taskCode(task),
            projectId: run.projectId,
            targetRepoId: run.targetRepoId,
            orcaRepoId: run.targetRepo.orcaRepoId,
            repoDisplayName: run.targetRepo.displayName,
            baseBranch: run.baseBranch,
            mergeCommitSha,
            prNumber: run.prNumber,
            prUrl: run.prUrl,
            consultBotId: relayBot.id,
            orcaBotId: relayBot.orcaBotId,
            botName: relayBot.name,
            botRoleTag: normalizeBotRoleTag(relayBot.roleTag),
            botAgent: relayBot.agent,
            prompt: `任务 ${taskCode(task)}「${task.title}」的 PR 已合入 ${run.baseBranch}（${mergeCommitSha?.slice(0, 7) ?? ""}）。请基于本次合并变更执行合并后专项巡检（如更新文档、检查变更影响或起草发行说明要点），输出简洁清晰的 Markdown 报告。`,
            triggerKind: "post_merge_relay",
          },
          requestedById: cmd.requestedById,
          wakeFetch: opts.wakeFetch,
        }).catch(() => {});

        await client.taskOrcaEvent.create({
          data: {
            runId: run.id,
            kind: "status_note",
            title: `已自动触发合并后接力专职 Bot：@${relayBot.name}`,
            actorBotId: relayBot.id,
            actorBotName: relayBot.name,
          },
        });
      }
    }

    await notify(client, {
      userIds: [task.reporterId, run.approvedById, run.triggeredById].filter((x): x is string => !!x),
      actorId: null,
      type: "task",
      title: `任务「${task.title}」已完成合并并回收开发工作区`,
      body: statusText,
      link: getTaskHref(task),
    });

    await queueTaskChanged(client, [task.id]);
    await publishTaskRunEvent(client, task.id, run.projectId, "MERGED", statusText);
  }
}

export async function handleTaskCommandFail(
  client: DbClient,
  cmd: { id: string; taskId: string | null; projectId: string | null; commandType: string },
  errorMessage: string,
) {
  if (!cmd.taskId) return;
  const run = await client.taskOrcaRun.findUnique({ where: { taskId: cmd.taskId } });
  if (!run) return;

  const cleanErr = redactSecrets(errorMessage)
    .replace(/(?:\/(?:Users|home|private|var|tmp|opt|mnt|root|Volumes)\/[^\s"'`<>:)]+|[A-Za-z]:\\[^\s"'`<>:)]+)/g, "[host-path]")
    .slice(0, 2000);
  const now = new Date();

  // 会诊失败不覆盖主流程状态（如 PR_READY），仅记录失败事件
  if (cmd.commandType === "task.bot_consult") {
    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "failed",
        title: "专职 Bot 专项会诊执行失败",
        bodyMarkdown: cleanErr,
      },
    });
    await publishTaskRunEvent(client, run.taskId, run.projectId, run.status, "专职 Bot 会诊执行失败");
    return;
  }

  await client.taskOrcaRun.update({
    where: { id: run.id },
    data: {
      status: "FAILED",
      statusText: `执行失败：${cleanErr.slice(0, 120)}`,
      statusUpdatedAt: now,
      lastError: cleanErr,
    },
  });

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "failed",
      title: `Orca 指令执行失败（${cmd.commandType}）`,
      bodyMarkdown: cleanErr,
    },
  });

  await publishTaskRunEvent(client, run.taskId, run.projectId, "FAILED", `执行失败：${cleanErr.slice(0, 120)}`);
}
