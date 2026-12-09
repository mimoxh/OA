import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { enqueueOrcaCommand } from "@/lib/orca/commands";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { sanitizeOrcaText } from "@/lib/orca/redact";
import { audit } from "@/lib/services/notify";

const idSchema = z.string().trim().min(1).max(200).regex(/^[\w:.-]+$/);
const textSchema = z.string().trim().min(1).max(4000);

async function finishEnqueue(client: DbClient, user: OrcaActor, input: Parameters<typeof enqueueOrcaCommand>[1], action: string, entityId: string) {
  const cmd = await enqueueOrcaCommand(client, input);
  const enriched = cmd as typeof cmd & { hostOffline?: boolean; message?: string };
  await audit(client, { entityType: "orca_command", entityId, action, detail: ` enqueue ${input.commandType}`, userId: user.id });
  return { commandId: cmd.id, queued: true as const, hostOffline: enriched.hostOffline === true, message: enriched.message };
}

export async function enqueueWorkerAction(client: DbClient, user: OrcaActor, dispatchId: string, action: "stop" | "retry" | "send", raw: unknown) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, `worker_${action}`);
  const body = action === "send" ? textSchema.parse((raw as { message?: unknown })?.message ?? (raw as { body?: unknown })?.body) : undefined;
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
  const v = schema.parse(raw);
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
  const v = schema.parse(raw);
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
  const schema = z.object({ hostSetupId: idSchema, prompt: z.string().trim().min(1).max(8000), baseBranch: z.string().trim().max(160).optional(), agent: z.string().trim().max(80).optional(), name: z.string().trim().max(160).optional() });
  const v = schema.parse(raw);
  const setup = await client.orcaHostSetup.findUnique({ where: { id: v.hostSetupId } });
  if (!setup || setup.projectId !== logicalProjectId || setup.removedAt) throw new OrcaPluginError(404, "not_found", "目标 Setup 不存在或不属于该逻辑项目");
  return finishEnqueue(client, user, {
    nodeId: "", targetInstanceId: setup.instanceId, commandType: "worktree.launch_agent",
    payload: { orcaRepoId: setup.orcaRepoId, prompt: sanitizeOrcaText(v.prompt), baseBranch: v.baseBranch ?? setup.defaultBranch ?? "main", agent: v.agent, name: v.name },
    requestedById: user.id,
  }, "worktree_launch_agent", logicalProjectId);
}
