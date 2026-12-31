/**
 * 工作流的 MCP Server：登记、同步工具、按登记调用（不依赖 next/*）。协议部分在 mcp-client.ts。
 * 管理入口都要求 workflow:manage。凭据加密保存，返回值、审计与错误信息里没有明文。
 *
 * 同步到的工具默认停用、按写入对待，管理员逐个启用并标注读写。参数定义变化后自动停用，要重新确认。
 */
import "server-only";
import { z } from "zod";
import type { WorkflowMcpServer, WorkflowMcpTool } from "@/generated/prisma/client";
import { decryptApiKey, maskStoredApiKey } from "@/lib/ai/secret";
import type { DbClient, Tx, db } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit, notify } from "@/lib/services/notify";
import { parseInput } from "@/lib/validate";
import { paramFieldsOf, type ParamField } from "../editor/param-fields";
import type { WorkflowDependency } from "../publish-shared";
import { assertWorkflowPermission } from "../server/access";
import { countReferences, deletionBlocker, loadReferences } from "../server/references";
import { WorkflowConnectionError, authColumns, authHeaders, connectionFields } from "./connections";
import { CONNECTION_AUTH_KINDS } from "./connections-shared";
import { WorkflowMcpError, callMcpTool, testMcpServer, type McpCallOutput, type McpHandshake, type McpOptions, type McpTarget } from "./mcp-client";
import { MCP_EFFECTS, MCP_EFFECT_LABELS, type McpEffect, type McpServerStatus, type McpTestResult, type WorkflowMcpServerInput, type WorkflowMcpServerView, type WorkflowMcpToolView } from "./mcp-shared";
import { assertOutboundUrl } from "./outbound";

type RootClient = typeof db;
type McpDependency = Extract<WorkflowDependency, { kind: "mcp" }>;

const invalid = (message: string) => new WorkflowConnectionError("invalid_input", message);
const notFound = (message: string) => new WorkflowConnectionError("not_found", message);

const inputSchema = z.object({ ...connectionFields, url: z.string().trim().min(1, "请填写 MCP Server 地址").max(2000, "地址过长") });
const toolSchema = z.object({ enabled: z.boolean(), effect: z.enum(MCP_EFFECTS, "读写标注不正确"), schemaHash: z.string().max(100) });

function toColumns(raw: WorkflowMcpServerInput, current: WorkflowMcpServer | null) {
  const input = parseInput(inputSchema, raw);
  const url = assertOutboundUrl(input.url, input.allowPrivateNetwork);
  if (url.search || url.hash) throw invalid("地址不能带查询串或 #，凭据请填到认证方式里");
  return { name: input.name, url: url.toString(), ...authColumns(input, url, current), allowPrivateNetwork: input.allowPrivateNetwork };
}

// ───────────── 展示 ─────────────

export function paramsOf(schemaJson: string): WorkflowMcpToolView["params"] {
  const { names, required } = topLevelParams(schemaJson);
  return [...required.map((name) => ({ name, required: true })), ...names.filter((n) => !required.includes(n)).map((name) => ({ name, required: false }))];
}

/** 编辑器表单的字段。声明里只写了必填、没写定义的也要能填 */
export function mcpParamFields(schemaJson: string): ParamField[] {
  const fields = paramFieldsOf(JSON.parse(schemaJson));
  const undeclared = topLevelParams(schemaJson).required.filter((key) => !fields.some((f) => f.key === key));
  return [...fields, ...undeclared.map((key): ParamField => ({ key, label: null, description: null, required: true, type: { type: "any" }, control: { kind: "json" } }))];
}

/** 顶层参数名。closed：不接受其他参数 */
function topLevelParams(schemaJson: string): { names: string[]; required: string[]; closed: boolean } {
  const schema = JSON.parse(schemaJson) as { properties?: unknown; required?: unknown; additionalProperties?: unknown };
  const { properties, required } = schema;
  return {
    names: typeof properties === "object" && properties !== null ? Object.keys(properties) : [],
    required: Array.isArray(required) ? required.filter((x) => typeof x === "string") : [],
    closed: schema.additionalProperties === false,
  };
}

const effectOf = (t: Pick<WorkflowMcpTool, "effect">): McpEffect => (t.effect === "READ" ? "READ" : "WRITE");

function statusOf(s: WorkflowMcpServer): McpServerStatus {
  if (!s.enabled) return "disabled";
  if (s.authFailedAt) return "auth_failed";
  return s.lastTestOk === null ? "untested" : s.lastTestOk ? "enabled" : "test_failed";
}

export async function listWorkflowMcpServers(client: DbClient, userId: string): Promise<WorkflowMcpServerView[]> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const rows = await client.workflowMcpServer.findMany({ include: { tools: { orderBy: { name: "asc" } } }, orderBy: [{ enabled: "desc" }, { name: "asc" }, { id: "asc" }] });
  const references = await loadReferences(client, "mcp_server", rows.map((s) => s.id));
  return rows.map((s) => ({
    id: s.id,
    name: s.name,
    url: s.url,
    authKind: CONNECTION_AUTH_KINDS.find((k) => k === s.authKind) ?? "NONE",
    authName: s.authName ?? "",
    secretMask: maskStoredApiKey(s.secretEncrypted),
    allowPrivateNetwork: s.allowPrivateNetwork,
    enabled: s.enabled,
    status: statusOf(s),
    protocolVersion: s.protocolVersion,
    lastError: s.lastError,
    tools: s.tools.map((t) => ({ id: t.id, name: t.name, description: t.description, params: paramsOf(t.inputSchemaJson), schemaHash: t.schemaHash, enabled: t.enabled, effect: effectOf(t), missing: !!t.missingAt })),
    usedBy: countReferences(references.get(s.id)),
  }));
}

// ───────────── 登记 ─────────────

/** 在事务里校验权限后写入，并记审计；detail 不写地址和凭据。lock 是事务的第一条语句，用来先拿到写锁 */
function write(client: RootClient, userId: string, action: string, fn: (tx: Tx) => Promise<{ id: string; name: string; note?: string }>, lock?: (tx: Tx) => Promise<unknown>): Promise<{ id: string }> {
  return client.$transaction(async (tx) => {
    await lock?.(tx);
    await assertWorkflowPermission(tx, userId, "workflow:manage");
    const { id, name, note } = await fn(tx);
    await auditServer(tx, { id, name }, action, note, userId);
    return { id };
  });
}

const auditServer = (tx: Tx, server: { id: string; name: string }, action: string, note: string | undefined, userId: string | null) =>
  audit(tx, { entityType: "workflow_mcp_server", entityId: server.id, action, detail: note ? `${server.name}（${note}）` : server.name, userId });

async function find(tx: DbClient, id: string): Promise<WorkflowMcpServer> {
  const row = await tx.workflowMcpServer.findUnique({ where: { id } });
  if (!row) throw notFound("MCP Server 不存在或已删除");
  return row;
}

export function createWorkflowMcpServer(client: RootClient, userId: string, input: WorkflowMcpServerInput): Promise<{ id: string }> {
  return write(client, userId, "create", async (tx) => {
    const row = await tx.workflowMcpServer.create({ data: { ...toColumns(input, null), createdById: userId } });
    return { id: row.id, name: row.name, note: row.allowPrivateNetwork ? "允许访问内网" : undefined };
  });
}

export function updateWorkflowMcpServer(client: RootClient, userId: string, id: string, input: WorkflowMcpServerInput): Promise<{ id: string }> {
  return write(client, userId, "update", async (tx) => {
    const current = await find(tx, id);
    const columns = toColumns(input, current);
    const moved = columns.url !== current.url;
    const newSecret = columns.secretEncrypted !== current.secretEncrypted;
    const reset = moved || newSecret || columns.authKind !== current.authKind || columns.authName !== current.authName;
    const row = await tx.workflowMcpServer.update({
      where: { id },
      data: { ...columns, ...(reset ? { authFailedAt: null, lastTestAt: null, lastTestOk: null, lastError: null } : {}), ...(moved ? { protocolVersion: null } : {}) },
    });
    // 换了地址就可能是另一个服务，同名工具也要重新确认
    if (moved) await tx.workflowMcpTool.updateMany({ where: { serverId: id }, data: { enabled: false, effect: "WRITE" } });
    const notes = [
      moved && "更换地址，停用全部工具",
      newSecret && (row.secretEncrypted ? "更换凭据" : "清除凭据"),
      row.allowPrivateNetwork !== current.allowPrivateNetwork && (row.allowPrivateNetwork ? "允许访问内网" : "禁止访问内网"),
    ].filter(Boolean);
    return { id, name: row.name, note: notes.join("、") || undefined };
  });
}

export function setWorkflowMcpServerEnabled(client: RootClient, userId: string, id: string, enabled: boolean): Promise<{ id: string }> {
  return write(client, userId, enabled ? "enable" : "disable", async (tx) => {
    await find(tx, id);
    return tx.workflowMcpServer.update({ where: { id }, data: { enabled }, select: { id: true, name: true } });
  });
}

/** 有引用时不能删除，见 deleteWorkflowConnection */
export async function deleteWorkflowMcpServer(client: RootClient, userId: string, id: string): Promise<{ id: string }> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const remove = async (tx: Tx) => {
    const blocker = await deletionBlocker(tx, "mcp_server", await find(tx, id));
    if (blocker) throw invalid(blocker);
    return tx.workflowMcpServer.delete({ where: { id }, select: { id: true, name: true } });
  };
  return write(client, userId, "delete", remove, (tx) => tx.workflowMcpServer.updateMany({ where: { id }, data: { enabled: false } }));
}

/** 启用、停用工具或改读写标注。schemaHash 是管理员看到的那一版定义 */
export function setWorkflowMcpTool(client: RootClient, userId: string, toolId: string, raw: { enabled: boolean; effect: McpEffect; schemaHash: string }): Promise<{ id: string }> {
  return write(client, userId, "update_tool", async (tx) => {
    const input = parseInput(toolSchema, raw);
    const tool = await tx.workflowMcpTool.findUnique({ where: { id: toolId }, include: { server: true } });
    if (!tool) throw notFound("工具不存在或已删除");
    if (tool.schemaHash !== input.schemaHash) throw invalid(`工具「${tool.name}」的定义已变化，请刷新后重新确认`);
    if (input.enabled && tool.missingAt) throw invalid(`MCP Server 已不再提供工具「${tool.name}」，不能启用`);
    const before = effectOf(tool);
    await tx.workflowMcpTool.update({ where: { id: toolId }, data: { enabled: input.enabled, effect: input.effect } });
    return { id: tool.serverId, name: tool.server.name, note: `${tool.name}：${input.enabled ? "启用" : "停用"}，${before === input.effect ? MCP_EFFECT_LABELS[before] : `读写标注由「${MCP_EFFECT_LABELS[before]}」改为「${MCP_EFFECT_LABELS[input.effect]}」`}` };
  });
}

// ───────────── 连接 ─────────────

function targetOf(s: WorkflowMcpServer): McpTarget {
  const headers = authHeaders(s);
  // authHeaders 已确认能解密。Basic 与 Bearer 的编码结果同样是凭据
  const encoded = Object.values(headers).flatMap((v) => [v, v.replace(/^(?:Basic|Bearer) /, "")]);
  const secrets = Object.keys(headers).length ? [decryptApiKey(s.secretEncrypted) ?? "", ...encoded] : [];
  return { url: s.url, allowPrivateNetwork: s.allowPrivateNetwork, headers, secrets };
}

/** 仍是发起请求时的地址与认证；期间改过就不能把结果记到新配置上 */
const sameConfig = (s: WorkflowMcpServer) => ({ id: s.id, url: s.url, authKind: s.authKind, authName: s.authName, secretEncrypted: s.secretEncrypted });

/** 标记鉴权失效，首次标记时通知登记人 */
async function markAuthFailed(client: RootClient, server: WorkflowMcpServer, now: Date): Promise<void> {
  const { flush } = await withRealtimeBuffer(() =>
    client.$transaction(async (tx) => {
      const { count } = await tx.workflowMcpServer.updateMany({ where: { ...sameConfig(server), authFailedAt: null }, data: { authFailedAt: now } });
      if (!count) return;
      await auditServer(tx, server, "auth_failed", undefined, null);
      await notify(tx, {
        userIds: [server.createdById],
        type: "system",
        title: `MCP Server「${server.name}」鉴权失效`,
        body: "对方拒绝了保存的凭据，使用它的流程步骤会失败。请更换凭据后重新测试连接。",
        link: "/settings/workflow?tab=mcp",
      });
    }),
  );
  await flush().catch((e) => console.error("[workflow] 通知下发失败", server.id, e));
}

/** 测试连接并同步工具。连接失败也是正常结果，记下原因后返回 */
export async function testWorkflowMcpServer(client: RootClient, userId: string, id: string, options: McpOptions = {}): Promise<McpTestResult> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const server = await find(client, id);
  const started = performance.now();
  let result: McpHandshake | WorkflowMcpError;
  try {
    result = await testMcpServer(targetOf(server), options);
  } catch (e) {
    if (e instanceof WorkflowMcpError) result = e;
    // 凭据无法解密
    else if (e instanceof WorkflowConnectionError) result = new WorkflowMcpError("failed", e.message);
    else throw e;
  }
  const durationMs = Math.round(performance.now() - started);
  const now = new Date();
  const failure = result instanceof WorkflowMcpError ? result : null;
  const handshake = result instanceof WorkflowMcpError ? null : result;

  const changes = await client.$transaction(async (tx) => {
    const { count } = await tx.workflowMcpServer.updateMany({
      where: sameConfig(server),
      data: { lastTestAt: now, lastTestOk: !failure, lastError: failure?.message ?? null, ...(handshake ? { protocolVersion: handshake.protocolVersion, authFailedAt: null } : {}) },
    });
    if (!count) throw invalid("测试期间 MCP Server 的配置已修改，请重新测试");
    // 连接期间可能被收回权限
    await assertWorkflowPermission(tx, userId, "workflow:manage");
    const synced = handshake && (await syncTools(tx, id, handshake, now));
    await auditServer(tx, server, "test_connection", failure ? "失败" : `${handshake!.tools.length} 个工具`, userId);
    return synced;
  });
  if (failure?.code === "auth_failed") await markAuthFailed(client, server, now);
  if (!handshake || !changes) return { ok: false, durationMs, error: failure!.message };
  const { protocolVersion, transport, tools, skipped, complete } = handshake;
  return { ok: true, durationMs, protocolVersion, transport, toolCount: tools.length, ...changes, readOnlyHints: tools.filter((t) => t.readOnlyHint).map((t) => t.name), skipped, complete };
}

async function syncTools(tx: Tx, serverId: string, { tools, complete }: McpHandshake, now: Date) {
  const known = new Map((await tx.workflowMcpTool.findMany({ where: { serverId } })).map((t) => [t.name, t]));
  let added = 0;
  let changed = 0;
  for (const { name, description, inputSchema, schemaHash } of tools) {
    const old = known.get(name);
    const definition = { description, inputSchemaJson: JSON.stringify(inputSchema), schemaHash, missingAt: null };
    if (!old) {
      await tx.workflowMcpTool.create({ data: { serverId, name, ...definition } });
      added++;
    } else if (old.schemaHash !== schemaHash) {
      await tx.workflowMcpTool.update({ where: { id: old.id }, data: { ...definition, enabled: false, effect: "WRITE" } });
      changed++;
    } else if (old.missingAt || old.description !== description) {
      await tx.workflowMcpTool.update({ where: { id: old.id }, data: definition });
    }
  }
  // 没列完时，没见到的不能算没有
  const listed = new Set(tools.map((t) => t.name));
  const gone = complete ? [...known.values()].filter((t) => !listed.has(t.name)) : [];
  await tx.workflowMcpTool.updateMany({ where: { id: { in: gone.map((t) => t.id) }, missingAt: null }, data: { missingAt: now } });
  return { added, changed, missing: gone.length };
}

// ───────────── 流程使用 ─────────────

type UsableTool = { server: WorkflowMcpServer; tool: WorkflowMcpTool; dependency: McpDependency };

/** 流程此刻能否使用这个工具；不能时给出原因。pinned 是发布时固定的定义 */
export async function usableMcpTool(client: DbClient, serverId: string, toolName: string, pinned?: McpDependency): Promise<UsableTool | { problem: string }> {
  const row = await client.workflowMcpTool.findUnique({ where: { serverId_name: { serverId, name: toolName } }, include: { server: true } });
  if (!row) return { problem: `MCP 工具「${toolName}」没有登记` };
  const { server, ...tool } = row;
  if (!server.enabled) return { problem: `MCP Server「${server.name}」已停用` };
  if (tool.missingAt) return { problem: `MCP Server「${server.name}」已不再提供工具「${toolName}」` };
  if (!tool.enabled) return { problem: `MCP 工具「${toolName}」没有启用，请联系管理员确认` };
  const effect = effectOf(tool) === "READ" ? "read" : "write";
  if (pinned && pinned.schemaHash !== tool.schemaHash) return { problem: `MCP 工具「${toolName}」的定义在发布后有变化，请按新的定义检查参数并重新发布` };
  return { server, tool, dependency: { kind: "mcp", serverId, serverName: server.name, toolName, schemaHash: tool.schemaHash, effect } };
}

/** 参数名与登记的定义对不上时返回说明；取值由对方校验 */
export function checkMcpArgs(tool: WorkflowMcpTool, args: Record<string, unknown>): string | null {
  const { names, required, closed } = topLevelParams(tool.inputSchemaJson);
  const lacking = required.filter((name) => !Object.hasOwn(args, name));
  if (lacking.length) return `缺少参数 ${lacking.join("、")}`;
  const extra = closed ? Object.keys(args).filter((name) => !names.includes(name)) : [];
  return extra.length ? `工具没有参数 ${extra.join("、")}` : null;
}

/** 调用工具；对方拒绝凭据时标记鉴权失效，恢复后清除标记 */
export async function invokeMcpTool(client: RootClient, { server, tool, dependency }: UsableTool, args: Record<string, unknown>, options: McpOptions & { now: () => Date }): Promise<McpCallOutput> {
  try {
    const output = await callMcpTool(targetOf(server), { name: tool.name, args, schemaHash: tool.schemaHash, write: dependency.effect === "write" }, options);
    if (server.authFailedAt) await client.workflowMcpServer.updateMany({ where: sameConfig(server), data: { authFailedAt: null } });
    return output;
  } catch (e) {
    if (e instanceof WorkflowMcpError && e.code === "auth_failed") await markAuthFailed(client, server, options.now());
    throw e;
  }
}
