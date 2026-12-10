import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { enqueueOrcaCommand } from "@/lib/orca/commands";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { sanitizeOrcaText } from "@/lib/orca/redact";
import { audit } from "@/lib/services/notify";
import { validateCheckoutDestination, validateCloneUrl } from "./checkout-input";

const idSchema = z.string().trim().min(1).max(200).regex(/^[\w:.-]+$/);
const textSchema = z.string().trim().min(1).max(4000);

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

export async function enqueueWorkerAction(client: DbClient, user: OrcaActor, dispatchId: string, action: "stop" | "retry" | "send", raw: unknown) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, `worker_${action}`);
  const body = action === "send" ? parseInput(textSchema, (raw as { message?: unknown })?.message ?? (raw as { body?: unknown })?.body) : undefined;
  const worker = await client.orcaWorker.findUnique({ where: { dispatchId } });
  if (!worker) throw new OrcaPluginError(404, "not_found", "Worker 不存在");
  const instanceId = worker.executorInstanceId ?? worker.originInstanceId;
  if (!instanceId) throw new OrcaPluginError(409, "host_unmanaged", "Worker 不属于可寻址受管实例");
  return finishEnqueue(client, user, {
    nodeId: "", targetInstanceId: instanceId, commandType: `worker.${action}` as never,
    payload: { dispatchId, remoteDispatchId: dispatchId, ...(body ? { message: sanitizeOrcaText(body) } : {}) },
    requestedById: user.id,
  }, `worker_${action}`, dispatchId);
}

export async function enqueueBotTopic(client: DbClient, user: OrcaActor, botId: string, raw: unknown) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, "bot_start_topic");
  const schema = z.object({ subject: z.string().trim().min(1).max(160), body: z.string().trim().min(1).max(8000) });
  const v = parseInput(schema, raw);
  const bot = await client.orcaBot.findUnique({ where: { id: botId } });
  if (!bot?.instanceId) throw new OrcaPluginError(409, "host_unmanaged", "Bot 不属于可寻址受管实例");
  return finishEnqueue(client, user, {
    nodeId: "", targetInstanceId: bot.instanceId, commandType: "bot.start_topic",
    payload: { orcaBotId: bot.orcaBotId, subject: sanitizeOrcaText(v.subject), body: sanitizeOrcaText(v.body) },
    requestedById: user.id,
  }, "bot_start_topic", botId);
}

export async function enqueueCreateCheckout(client: DbClient, user: OrcaActor, logicalProjectId: string, raw: unknown) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, "setup_create_checkout");
  const schema = z.object({ instanceId: idSchema, cloneUrl: z.string().trim().min(1).max(500), destination: z.string().trim().min(1).max(500), folderName: z.string().trim().max(160).optional(), displayName: z.string().trim().max(160).optional() });
  const v = parseInput(schema, raw);
  const cloneUrlError = validateCloneUrl(v.cloneUrl);
  if (cloneUrlError) throw new OrcaPluginError(400, "invalid_payload", cloneUrlError);
  const destinationError = validateCheckoutDestination(v.destination);
  if (destinationError) throw new OrcaPluginError(400, "invalid_payload", destinationError);
  const instance = await client.orcaInstance.findUnique({ where: { id: v.instanceId } });
  if (!instance || instance.authority !== "bridge") throw new OrcaPluginError(409, "host_unmanaged", "目标实例不是受管 Bridge");
  const project = await client.orcaProject.findUnique({ where: { id: logicalProjectId } });
  if (!project) throw new OrcaPluginError(404, "not_found", "逻辑项目不存在");
  return finishEnqueue(client, user, {
    nodeId: "", targetInstanceId: instance.id, commandType: "setup.create_checkout",
    payload: { orcaProjectId: project.projectKey, cloneUrl: v.cloneUrl, destination: v.destination, folderName: v.folderName, displayName: v.displayName },
    requestedById: user.id,
  }, "setup_create_checkout", logicalProjectId);
}

export async function enqueueLaunchWorkspace(client: DbClient, user: OrcaActor, logicalProjectId: string, raw: unknown) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, "worktree_launch_agent");
  const schema = z.object({ hostSetupId: idSchema, prompt: z.string().trim().min(1).max(20000, "prompt 不能超过 20000 字"), baseBranch: z.string().trim().max(160).optional(), agent: z.string().trim().max(80).optional(), name: z.string().trim().max(160).optional(), workspaceKey: z.string().trim().max(200).optional() });
  const v = parseInput(schema, raw);
  const setup = await client.orcaHostSetup.findUnique({ where: { id: v.hostSetupId } });
  if (!setup || setup.projectId !== logicalProjectId || setup.removedAt) throw new OrcaPluginError(404, "not_found", "目标 Setup 不存在或不属于该逻辑项目");
  // 携带 workspaceKey 时：在既有工作区内启动 Agent（桥端本地校验该工作区归属），否则新建工作区
  if (v.workspaceKey) {
    const wt = await client.orcaWorktree.findFirst({ where: { instanceId: setup.instanceId, workspaceKey: v.workspaceKey, isArchived: false, removedAt: null }, select: { workspaceKey: true } });
    if (!wt) throw new OrcaPluginError(404, "not_found", "目标工作区不存在或已归档");
  }
  return finishEnqueue(client, user, {
    nodeId: "", targetInstanceId: setup.instanceId, commandType: "worktree.launch_agent",
    payload: {
      orcaRepoId: setup.orcaRepoId,
      prompt: sanitizeOrcaText(v.prompt),
      ...(v.workspaceKey ? { workspaceKey: v.workspaceKey } : { baseBranch: v.baseBranch ?? setup.defaultBranch ?? "main", name: v.name }),
      agent: v.agent,
    },
    requestedById: user.id,
  }, "worktree_launch_agent", logicalProjectId);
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

/** E9：逻辑项目级绑定入口。解析 setup -> legacy repo -> 委托 bindRepoToProject / syncRepoToNewProject。 */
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
  if (!setup.legacyRepoId) throw new OrcaPluginError(409, "host_unmanaged", "该检出没有对应的受管仓库，无法绑定");
  if (v.workMode === "BOT_LED") {
    if (!v.leadBotId) throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 模式必须指定 lead Bot");
    const lead = await client.orcaBot.findUnique({ where: { id: v.leadBotId }, select: { roleTag: true } });
    if (!lead || lead.roleTag !== "coordinator") throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 的 lead Bot 必须是 coordinator 角色");
  }
  const { bindRepoToProject, syncRepoToNewProject, setProjectBots, updateProjectBindingPolicy } = await import("@/lib/orca/service");

  let projectId: string;
  if (v.mode === "create") {
    if (!v.newProject?.name) throw new OrcaPluginError(400, "invalid_payload", "create 模式缺少新项目字段");
    const created = await syncRepoToNewProject(client, user, {
      repoId: setup.legacyRepoId,
      name: v.newProject.name,
      code: v.newProject.code,
      description: v.newProject.description ?? null,
      visibility: v.newProject.visibility ?? "PRIVATE",
      botIds: [],
      memberIds: v.newProject.memberIds ?? [],
      createDoc: v.newProject.createDoc ?? false,
    });
    projectId = created.project.id;
  } else {
    if (!v.oaProjectId) throw new OrcaPluginError(400, "invalid_payload", "bind 模式缺少 oaProjectId");
    projectId = v.oaProjectId;
    // 幂等：同一 OA 项目已绑定同逻辑项目另一 setup 的 legacy repo 时，更新既有绑定而非新建
    const existing = await client.projectOrcaBinding.findFirst({ where: { projectId, orcaProjectRefId: logicalProjectId } });
    if (!existing) {
      await bindRepoToProject(client, user, { projectId, repoId: setup.legacyRepoId, orcaProjectRefId: logicalProjectId });
    }
  }

  const binding = await client.projectOrcaBinding.findFirst({ where: { projectId, orcaProjectRefId: logicalProjectId } })
    ?? await client.projectOrcaBinding.findUnique({ where: { projectId_repoId: { projectId, repoId: setup.legacyRepoId } } });
  if (!binding) throw new OrcaPluginError(500, "internal_error", "绑定行创建失败");
  if (binding.repoId !== setup.legacyRepoId || !binding.orcaProjectRefId) {
    await client.projectOrcaBinding.update({ where: { id: binding.id }, data: { orcaProjectRefId: logicalProjectId } });
  }
  if (v.botIds?.length) {
    await setProjectBots(client, user, { projectId, botIds: v.botIds, primaryBotId: v.leadBotId ?? null });
  }
  await updateProjectBindingPolicy(client, user, {
    projectId,
    repoId: binding.repoId,
    defaultHostSetupId: v.defaultHostSetupId,
    hostPolicy: v.hostPolicy ?? "AUTO",
    pushRemoteName: v.pushRemoteName ?? undefined,
    defaultWorkMode: v.workMode,
    leadBotId: v.leadBotId ?? undefined,
  });
  await audit(client, { entityType: "orca_project", entityId: logicalProjectId, action: v.mode === "create" ? "logical_project_bind_create" : "logical_project_bind", detail: ` binding=${binding.id} project=${projectId}`, userId: user.id });
  return { bindingId: binding.id, projectId, logicalProjectId };
}

