/**
 * Bridge 指令生命周期统一回写路由器（进度续租、完成回写、失败回写），
 * 汇总调用 commands.ts、task-loop.ts 与 session-chat.ts（不依赖 next/*）。
 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import {
  assertOwnedActiveCommand,
  commandOwnershipWhere,
  DEFAULT_COMMAND_LEASE_MS,
  redactJsonValue,
  touchCommandLease,
  type IncrementalSessionPayload,
} from "./commands";
import { OrcaPluginError } from "./guard";
import { sanitizeOrcaOptional, sanitizeOrcaText, stripForbiddenBridgePayloadKeys } from "./redact";
import { safeJsonObject, sanitizeWorktreeId } from "./types";
import {
  handleSessionOrItemCommandComplete,
  handleSessionOrItemCommandFail,
  handleSessionOrItemCommandProgress,
} from "./session-chat";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { withOrcaTransaction } from "./v3/tx";
import {
  handleTaskCommandComplete,
  handleTaskCommandFail,
  handleTaskCommandProgress,
  isStaleRoundCommand,
  withAuthoritativeRoundToken,
} from "./task-loop";

const sessionEntrySchema = z.object({
  seq: z.number().int().min(0).max(100_000),
  kind: z.enum(["message", "tool_group", "tool"]).optional().default("message"),
  role: z.enum(["user", "assistant"]).optional().default("assistant"),
  content: z.string().max(120_000),
  toolName: z.string().max(120).nullish(),
  occurredAt: z.string().max(60).nullish(),
});

const incrementalSessionSchema = z.object({
  orcaSessionId: z.string().min(1).max(200),
  sessionKind: z.enum(["bot_chat", "workspace_agent", "worker_dispatch"]).optional(),
  orcaBotId: z.string().max(200).nullish(),
  worktreeName: z.string().max(160).nullish(),
  branch: z.string().max(200).nullish(),
  agent: z.string().max(60).nullish(),
  title: z.string().max(300).nullish(),
  state: z.enum(["working", "waiting", "blocked", "done", "closed", "inactive"]).optional(),
  lastAsked: z.string().max(2000).nullish(),
  lastSaid: z.string().max(2000).nullish(),
  isPartialTail: z.boolean().optional(),
  entries: z.array(sessionEntrySchema).max(500).optional(),
});

const progressSchema = z.object({
  phaseStatus: z.string().max(40).optional(),
  statusText: z.string().max(2000).nullish(),
  leaseMs: z.number().int().min(15_000).max(30 * 60_000).optional(),
  phase: z.string().max(40).optional(),
  checkpoint: z.unknown().nullish(),
  workBranch: z.string().max(200).nullish(),
  remoteDispatchId: z.string().max(120).nullish(),
  qaDispatchId: z.string().max(120).nullish(),
  remoteWorktreeRef: z.string().max(500).nullish(),
  session: incrementalSessionSchema.nullish(),
});

const failSchema = z.object({
  error: z.string().trim().min(1, "缺少错误原因").max(4000),
  checkpoint: z.unknown().nullish(),
});

export async function reportBridgeCommandProgress(
  client: DbClient,
  node: { id: string },
  commandId: string,
  rawInput: unknown,
  opts: { now?: Date } = {},
) {
  const cmd = await assertOwnedActiveCommand(client, node, commandId);
  const parsed = progressSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "进度上报参数不正确");
  }
  const v = parsed.data;
  const now = opts.now ?? new Date();
  const leaseUntil = await touchCommandLease(client, node, cmd.id, { leaseMs: v.leaseMs ?? DEFAULT_COMMAND_LEASE_MS, now });

  const cleanStatusText =
    typeof v.statusText === "string" && v.statusText.trim()
      ? sanitizeOrcaOptional(v.statusText.trim())?.slice(0, 120) ?? null
      : null;

  const checkpointClean = v.checkpoint === undefined ? undefined : stripForbiddenBridgePayloadKeys(redactJsonValue(v.checkpoint ?? null));
  const checkpointJson = checkpointClean === undefined ? undefined : JSON.stringify(checkpointClean);
  if (checkpointJson !== undefined && Buffer.byteLength(checkpointJson, "utf8") > 32 * 1024) {
    throw new OrcaPluginError(400, "invalid_payload", "checkpoint 超过 32KB 上限");
  }

  let storedCheckpointJson = checkpointJson;
  let runCheckpointJson = checkpointJson;
  let runId: string | null = null;
  // 旧轮次指令上报的 checkpoint 绝不能覆写 run 当前的 checkpointJson（否则旧 token 回灌）
  let staleRoundReceipt = false;
  if (cmd.taskId && checkpointJson !== undefined) {
    try {
      const payload = JSON.parse(cmd.payloadJson) as { runId?: unknown };
      runId = typeof payload.runId === "string" ? payload.runId : null;
    } catch {}
    const run = runId
      ? await client.taskOrcaRun.findUnique({ where: { id: runId }, select: { id: true, checkpointJson: true } })
      : await client.taskOrcaRun.findUnique({ where: { taskId: cmd.taskId }, select: { id: true, checkpointJson: true } });
    if (run && isStaleRoundCommand(cmd, run)) staleRoundReceipt = true;
    const checkpointObject = checkpointClean && typeof checkpointClean === "object" && !Array.isArray(checkpointClean)
      ? checkpointClean as Record<string, unknown>
      : null;
    if (checkpointObject) {
      storedCheckpointJson = JSON.stringify(withAuthoritativeRoundToken(checkpointObject, cmd.payloadJson, run?.checkpointJson));
      runCheckpointJson = storedCheckpointJson;
    } else {
      const authoritative = withAuthoritativeRoundToken({}, cmd.payloadJson, run?.checkpointJson);
      if (authoritative.roundToken) runCheckpointJson = JSON.stringify(authoritative);
    }
  }

  // 将人类可读的进度文案（如 Bridge 3.5.0「正在执行：<工具名>」）合并持久化进 OrcaCommand.checkpointJson，
  // 务必保留已有的 requestId / roundToken 等幂等字段，且不污染未携带 checkpoint 时的 taskOrcaRun.checkpointJson。
  if (cleanStatusText) {
    const baseObj =
      storedCheckpointJson !== undefined
        ? (safeJsonObject(storedCheckpointJson) ?? {})
        : (safeJsonObject(cmd.checkpointJson) ?? {});
    const mergedJson = JSON.stringify({ ...baseObj, statusText: cleanStatusText });
    if (Buffer.byteLength(mergedJson, "utf8") <= 32 * 1024) {
      storedCheckpointJson = mergedJson;
    }
  }

  if (v.phase !== undefined || storedCheckpointJson !== undefined) {
    await client.orcaCommand.update({
      where: { id: cmd.id },
      data: {
        ...(v.phase !== undefined ? { phase: v.phase } : {}),
        ...(storedCheckpointJson !== undefined ? { checkpointJson: storedCheckpointJson } : {}),
        lastProgressAt: now,
      },
    });
    if (cmd.taskId && runCheckpointJson !== undefined && !staleRoundReceipt) {
      await client.taskOrcaRun.updateMany({ where: runId ? { id: runId } : { taskId: cmd.taskId }, data: { checkpointJson: runCheckpointJson } });
    }
  } else {
    await client.orcaCommand.update({ where: { id: cmd.id }, data: { lastProgressAt: now } });
  }

  if (cmd.commandType.startsWith("task.")) {
    const cleanRef =
      typeof v.remoteWorktreeRef === "string" && v.remoteWorktreeRef.trim()
        ? sanitizeWorktreeId(v.remoteWorktreeRef.trim())
        : v.remoteWorktreeRef ?? null;
    await handleTaskCommandProgress(client, cmd, {
      phaseStatus: v.phaseStatus,
      statusText: sanitizeOrcaOptional(v.statusText ?? null),
      workBranch: v.workBranch,
      remoteDispatchId: v.remoteDispatchId,
      qaDispatchId: v.qaDispatchId,
      remoteWorktreeRef: cleanRef,
      session: (v.session ?? null) as IncrementalSessionPayload | null,
    });
  } else {
    await handleSessionOrItemCommandProgress(client, cmd, {
      statusText: sanitizeOrcaOptional(v.statusText ?? null),
      session: (v.session ?? null) as IncrementalSessionPayload | null,
    });
  }

  return { commandId: cmd.id, status: "RUNNING", claimLeaseUntil: leaseUntil.toISOString() };
}

export async function completeBridgeCommand(
  client: DbClient,
  node: { id: string },
  commandId: string,
  rawResult: unknown,
  opts: {
    wakeFetch?: typeof fetch;
    taskCompleteHandler?: typeof handleTaskCommandComplete;
  } = {},
) {
  const cmd = await assertOwnedActiveCommand(client, node, commandId);
  const resultObj: Record<string, unknown> =
    rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
      ? (rawResult as Record<string, unknown>)
      : {};
  const redactedResult = stripForbiddenBridgePayloadKeys(redactJsonValue(resultObj)) as Record<string, unknown>;
  const now = new Date();

  const ownership = await commandOwnershipWhere(client, node);
  const postCommitWakes: (() => Promise<boolean>)[] = [];
  const handlerOpts = { ...opts, deferWake: (task: () => Promise<boolean>) => postCommitWakes.push(task) };
  const { result, flush } = await withRealtimeBuffer(() => withOrcaTransaction(client, async (tx) => {
    const updated = await tx.orcaCommand.updateMany({
      where: { id: cmd.id, AND: [ownership], status: { in: ["CLAIMED", "RUNNING"] } },
      data: {
        status: "SUCCEEDED",
        resultJson: JSON.stringify(redactedResult).slice(0, 500_000),
        completedAt: now,
        claimLeaseUntil: null,
      },
    });
    if (updated.count !== 1) {
      throw new OrcaPluginError(409, "command_already_settled", "指令已被其他请求处理完成");
    }

    if (cmd.commandType.startsWith("task.")) {
      await (opts.taskCompleteHandler ?? handleTaskCommandComplete)(tx, cmd, redactedResult, handlerOpts);
    } else {
      await handleSessionOrItemCommandComplete(tx, cmd, redactedResult);
    }
    return { commandId: cmd.id, status: "SUCCEEDED", completedAt: now.toISOString() };
  }, { timeout: 30_000, maxWait: 5_000 }));
  await flush();
  for (const wake of postCommitWakes) void wake();
  return result;
}

export async function failBridgeCommand(
  client: DbClient,
  node: { id: string },
  commandId: string,
  rawInput: unknown,
  opts: {
    taskFailHandler?: typeof handleTaskCommandFail;
  } = {},
) {
  const cmd = await assertOwnedActiveCommand(client, node, commandId);
  const parsed = failSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "缺少错误信息");
  }
  const cleanError = sanitizeOrcaText(parsed.data.error).slice(0, 2000);
  const now = new Date();

  const ownership = await commandOwnershipWhere(client, node);
  const { result, flush } = await withRealtimeBuffer(() => withOrcaTransaction(client, async (tx) => {
    const updated = await tx.orcaCommand.updateMany({
      where: { id: cmd.id, AND: [ownership], status: { in: ["CLAIMED", "RUNNING"] } },
      data: {
        status: "FAILED",
        errorMessage: cleanError,
        completedAt: now,
        claimLeaseUntil: null,
      },
    });
    if (updated.count !== 1) {
      throw new OrcaPluginError(409, "command_already_settled", "指令状态已变更");
    }

    // 桥端上报的失败 checkpoint（含 failedStep）经脱敏后透传给任务失败处理，供单步恢复使用
    let failedStep: string | null = null;
    if (parsed.data.checkpoint && typeof parsed.data.checkpoint === "object") {
      const cleanCp = stripForbiddenBridgePayloadKeys(redactJsonValue(parsed.data.checkpoint)) as Record<string, unknown> | null;
      const step = cleanCp && typeof cleanCp.failedStep === "string" ? cleanCp.failedStep : null;
      if (step && ["push", "pr", "merge", "cleanup"].includes(step)) failedStep = step;
    }

    if (cmd.commandType.startsWith("task.")) {
      await (opts.taskFailHandler ?? handleTaskCommandFail)(tx, cmd, cleanError, { failedStep });
    } else {
      await handleSessionOrItemCommandFail(tx, cmd, cleanError);
    }
    return { commandId: cmd.id, status: "FAILED", completedAt: now.toISOString() };
  }, { timeout: 30_000, maxWait: 5_000 }));
  await flush();
  return result;
}
