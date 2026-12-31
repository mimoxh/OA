/**
 * 入站 Webhook（不依赖 next/*）：外部系统带签名调用 /api/workflow/hooks/<地址里的随机串>，触发流程的已发布版本。
 *
 * - 签名：X-OA-Signature: sha256=<hex HMAC-SHA256(密钥, "<时间戳>.<请求体>")>；带投递编号时签 "<时间戳>.<编号>.<请求体>"。
 *   时间戳与编号都在签名里，截到的请求换掉任何一个都不能重放。编号不含 "." 与 "{"，两种写法不会混淆。
 * - 去重：同一编号只运行一次；没带编号时按签名去重，原样重放也只运行一次。
 * - 不存在、已停用、流程不能触发的都答同一个 404；运行身份等内部原因只写进触发历史，不告诉调用方。
 * - 密钥明文只在创建与轮换时返回一次，不进列表、审计、日志与错误信息。
 */
import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { hitRateLimit } from "@/lib/ai/rate-limit";
import { decryptApiKey, encryptApiKey, maskStoredApiKey } from "@/lib/ai/secret";
import type { DbClient, Tx } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { MAX_NODE_PAYLOAD_BYTES } from "../core/limits";
import { HOOK_HEADERS, HOOK_NAME_MAX, type WorkflowWebhookItem } from "../webhooks-shared";
import { assertWorkflowAccess } from "./access";
import { WorkflowDefinitionError, openForChange, startFieldsOf } from "./definitions";
import { NodeError, type RootClient } from "./engine";
import { TRIGGERABLE_WORKFLOW } from "./events";
import { DEFAULT_HOOKS, type WorkflowHooks } from "./identity";
import { readRunInput } from "./nodes/start";
import { commit, fire, settle } from "./triggers";

export const MAX_HOOK_BODY_BYTES = 256 * 1024;
export const MAX_HOOK_CALLS_PER_MINUTE = 60;
/** 时间戳偏差的上限（秒），单个 Webhook 只能设得更严 */
const MAX_REPLAY_WINDOW_SEC = 300;
const DELIVERY = /^[\w:-]{1,200}$/;

// ───────────── 签名 ─────────────

type SignedMessage = { timestamp: string; delivery: string | null; body: Uint8Array };

export function signWebhook(secret: string, { timestamp, delivery, body }: SignedMessage): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${delivery === null ? "" : `${delivery}.`}`).update(body).digest("hex")}`;
}

/** 时间戳（Unix 秒）在允许的偏差内，且签名正确 */
export function verifyWebhook(secret: string, message: SignedMessage & { signature: string }, windowSec: number, now: Date): boolean {
  if (!/^\d{1,12}$/.test(message.timestamp)) return false;
  if (Math.abs(Math.floor(now.getTime() / 1000) - Number(message.timestamp)) > Math.min(windowSec, MAX_REPLAY_WINDOW_SEC)) return false;
  const expected = Buffer.from(signWebhook(secret, message));
  const actual = Buffer.from(message.signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ───────────── 入站 ─────────────

const reply = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
const notFound = () => reply(404, { error: "Webhook 不存在或已停用" });
const tooMany = () => reply(429, { error: "请求过于频繁，请稍后再试" }, { "Retry-After": "60" });

/** 超过上限时停止读取，返回 null。签名按原始字节计算，这里不解码 */
async function readBody(req: Request): Promise<Buffer | null> {
  if (Number(req.headers.get("content-length")) > MAX_HOOK_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_HOOK_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function parseObject(body: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readSecret(id: string, cipher: string): string | null {
  try {
    return decryptApiKey(cipher);
  } catch {
    console.error("[workflow] Webhook 密钥无法解密，请轮换", id);
    return null;
  }
}

type Triggered = { status: "fired" | "duplicate"; runId: string } | { status: "bad_input"; message: string } | { status: "failed" | "gone" };

/** 建立运行，与历史同一事务。secretEncrypted 是验签时用的密文：其间被停用或轮换过就不触发 */
async function trigger(root: RootClient, hook: { id: string; secretEncrypted: string }, key: string, body: Record<string, unknown>, now: Date, hooks: WorkflowHooks): Promise<Triggered> {
  return commit(root, async (tx) => {
    // 第一条语句就写：先拿到 SQLite 写锁，同时到达的重复投递排队处理
    const { count } = await tx.workflowWebhook.updateMany({ where: { id: hook.id, secretEncrypted: hook.secretEncrypted, enabled: true, workflow: TRIGGERABLE_WORKFLOW }, data: { lastTriggeredAt: now } });
    if (!count) return { status: "gone" };
    const { workflowId, workflow } = await tx.workflowWebhook.findUniqueOrThrow({ where: { id: hook.id }, select: { workflowId: true, workflow: { select: { publishedVersionId: true } } } });
    const source = { id: hook.id, workflowId, kind: "WEBHOOK", fixedInputJson: null, workflow };
    let problem: string | null = null;
    const fired = await fire(tx, source, hooks, {
      key,
      chainDepth: 0,
      input: async (_identity, definitionJson) => {
        const { value, problems } = readRunInput(startFieldsOf(definitionJson) ?? [], body);
        if (problems.length) problem = `运行输入不正确：${problems.join("；")}`;
        else if (Buffer.byteLength(JSON.stringify(value)) > MAX_NODE_PAYLOAD_BYTES) problem = `运行输入不能超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB`;
        if (problem) throw new NodeError("node_failed", problem);
        return value;
      },
    });
    await settle(tx, source, fired, {}, now);
    if ("runId" in fired) return { status: fired.status, runId: fired.runId };
    return problem ? { status: "bad_input", message: problem } : { status: "failed" };
  });
}

/** 处理一次入站调用；公开路由，除签名外没有别的登录校验 */
export async function handleWorkflowHook(root: RootClient, req: Request, token: string, hooks: WorkflowHooks = DEFAULT_HOOKS): Promise<Response> {
  if (process.env.WORKFLOW_HOOKS === "off") return reply(503, { error: "Webhook 触发已暂停" });
  const hook = await root.workflowWebhook.findFirst({ where: { pathToken: token, enabled: true, workflow: TRIGGERABLE_WORKFLOW }, select: { id: true, secretEncrypted: true, allowReplayWindowSec: true } });
  if (!hook) return notFound();

  const body = await readBody(req);
  if (!body) return reply(413, { error: `请求体不能超过 ${MAX_HOOK_BODY_BYTES / 1024} KB` });
  const delivery = req.headers.get("idempotency-key") ?? req.headers.get(HOOK_HEADERS.delivery);
  if (delivery !== null && !DELIVERY.test(delivery)) return reply(400, { error: "投递编号只能包含字母、数字、下划线、冒号与连字符，最长 200 个字符" });

  const now = new Date();
  const signature = req.headers.get(HOOK_HEADERS.signature) ?? "";
  const secret = readSecret(hook.id, hook.secretEncrypted);
  if (!secret || !verifyWebhook(secret, { timestamp: req.headers.get(HOOK_HEADERS.timestamp) ?? "", delivery, body, signature }, hook.allowReplayWindowSec, now)) {
    // 与正常调用分开计数：知道地址的人不能靠乱发请求占满额度
    return hitRateLimit(`workflow-hook-denied:${hook.id}`, MAX_HOOK_CALLS_PER_MINUTE, 60_000) ? tooMany() : reply(401, { error: "签名不正确或已过期" });
  }
  if (hitRateLimit(`workflow-hook:${hook.id}`, MAX_HOOK_CALLS_PER_MINUTE, 60_000)) return tooMany();
  const input = parseObject(body);
  if (!input) return reply(400, { error: "请求体须为 JSON 对象" });

  try {
    const result = await trigger(root, hook, delivery === null ? `signature:${signature}` : `delivery:${delivery}`, input, now, hooks);
    switch (result.status) {
      case "fired":
        return reply(202, { runId: result.runId });
      case "duplicate":
        return reply(202, { runId: result.runId, duplicate: true });
      case "bad_input":
        return reply(422, { error: result.message });
      case "failed":
        return reply(409, { error: "流程当前不能运行，请联系流程所有者" });
      case "gone":
        return notFound();
    }
  } catch (e) {
    // 数据库错误的信息里可能带着请求内容，只记类别
    console.error("[workflow] Webhook 触发失败", hook.id, (e as { code?: string }).code ?? (e instanceof Error ? e.name : "unknown"));
    return reply(500, { error: "触发时出错，请稍后用同一投递编号重试" });
  }
}

// ───────────── 管理 ─────────────

const invalid = (message: string) => new WorkflowDefinitionError("invalid_input", message);
const pathOf = (token: string) => `/api/workflow/hooks/${token}`;
const newSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;

function readName(raw: string): string {
  const name = raw.trim();
  if (!name || name.length > HOOK_NAME_MAX) throw invalid(`请填写名称，最长 ${HOOK_NAME_MAX} 个字`);
  return name;
}

/** 流程的 Webhook，先建的在前。能看流程内容的人都能看，看不到密钥 */
export async function listWebhooks(client: DbClient, userId: string, workflowId: string): Promise<WorkflowWebhookItem[]> {
  await assertWorkflowAccess(client, userId, workflowId, "view");
  const rows = await client.workflowWebhook.findMany({ where: { workflowId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return Promise.all(
    rows.map(async ({ id, name, enabled, pathToken, secretEncrypted, lastTriggeredAt, createdAt }) => {
      const last = await client.workflowTriggerHistory.findFirst({ where: { workflowId, triggerId: id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { status: true, detail: true } });
      return { id, name, enabled, path: pathOf(pathToken), secret: maskStoredApiKey(secretEncrypted) ?? "未配置", lastTriggeredAt, lastStatus: last?.status ?? null, lastError: last?.detail ?? null, createdAt };
    }),
  );
}

/** 添加 Webhook，须能发布该流程。返回的密钥只有这一次能看到 */
export async function createWebhook(root: RootClient, userId: string, workflowId: string, input: { name: string }): Promise<{ id: string; path: string; secret: string }> {
  return root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "publish");
    const name = readName(input.name);
    const secret = newSecret();
    const { id, pathToken } = await tx.workflowWebhook.create({ data: { workflowId, name, secretEncrypted: encryptApiKey(secret), pathToken: randomBytes(32).toString("base64url"), createdById: actor.id } });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: "webhook_created", detail: `「${workflow.name}」：${name}`, userId: actor.id });
    return { id, path: pathOf(pathToken), secret };
  });
}

/** 改一个 Webhook 并写审计 */
async function change<T>(root: RootClient, userId: string, workflowId: string, webhookId: string, action: string, apply: (tx: Tx) => Promise<T>): Promise<T> {
  return root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "publish");
    const hook = await tx.workflowWebhook.findFirst({ where: { id: webhookId, workflowId }, select: { name: true } });
    if (!hook) throw invalid("Webhook 不存在");
    const result = await apply(tx);
    await audit(tx, { entityType: "workflow", entityId: workflowId, action, detail: `「${workflow.name}」：${hook.name}`, userId: actor.id });
    return result;
  });
}

export async function renameWebhook(root: RootClient, userId: string, workflowId: string, webhookId: string, name: string): Promise<void> {
  await change(root, userId, workflowId, webhookId, "webhook_updated", (tx) => tx.workflowWebhook.update({ where: { id: webhookId }, data: { name: readName(name) } }));
}

/** 换新密钥，旧的立即失效，地址不变。返回的密钥只有这一次能看到 */
export async function rotateWebhookSecret(root: RootClient, userId: string, workflowId: string, webhookId: string): Promise<{ secret: string }> {
  const secret = newSecret();
  await change(root, userId, workflowId, webhookId, "webhook_secret_rotated", (tx) => tx.workflowWebhook.update({ where: { id: webhookId }, data: { secretEncrypted: encryptApiKey(secret) } }));
  return { secret };
}

/** 删除后地址立即失效；已经排队或在执行的运行与触发历史不受影响 */
export async function deleteWebhook(root: RootClient, userId: string, workflowId: string, webhookId: string): Promise<void> {
  await change(root, userId, workflowId, webhookId, "webhook_deleted", (tx) => tx.workflowWebhook.delete({ where: { id: webhookId } }));
}

/** 启停单个 Webhook；审计动作与触发器的启停相同（见 setWorkflowTriggerEnabled） */
export async function setWebhookEnabled(root: RootClient, userId: string, workflowId: string, webhookId: string, enabled: boolean): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "toggle");
    const hook = await tx.workflowWebhook.findFirst({ where: { id: webhookId, workflowId }, select: { name: true, enabled: true } });
    if (!hook) throw invalid("Webhook 不存在");
    if (hook.enabled === enabled) return;
    await tx.workflowWebhook.update({ where: { id: webhookId }, data: { enabled } });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: enabled ? "enable" : "disable", detail: `「${workflow.name}」：Webhook ${hook.name}`, userId: actor.id });
  });
}
