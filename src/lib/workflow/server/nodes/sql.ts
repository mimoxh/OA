/**
 * SQL 节点查询 OA 自身库：把用到的表按白名单列与运行身份的数据范围取出，装进子进程里的内存副本再执行语句。
 * 白名单以外的数据从不进入执行语句的进程。
 *
 * - 需要 workflow:manage，以及所用表对应页面的查看权限；权限取节点开始前刚重验过的身份。
 * - 任何一张表的可见行超过上限就报错，不返回部分合计。
 * - 设 WORKFLOW_SQL_OA=off 停用。
 */
import "server-only";
import { setImmediate as yieldToEvents } from "node:timers/promises";
import type { Prisma } from "@/generated/prisma/client";
import { appName, moduleOfPermission } from "@/lib/apps";
import { getDisabledApps } from "@/lib/apps-store";
import { customerScopeWhere, opportunityScopeWhere, projectScopeWhere, salesScopeWhere, warehouseScopeWhere, type ScopeSubject } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import { loadHiddenOrcaVirtualUsers } from "@/lib/orca/bot-identity";
import { hasPermission, type Permission } from "@/lib/permissions";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import type { ExpressionContext } from "../../core/expression";
import { MAX_NODE_PAYLOAD_BYTES } from "../../core/limits";
import { utf8Bytes } from "../../core/schema";
import { SandboxError, runInChild } from "../../sandbox/child";
import { MAX_OA_TABLE_ROWS, OA_TABLES, type OaTableName } from "../../sql/oa-tables";
import { SqlStatementError, parseOaStatement, type OaStatement } from "../../sql/statement";
import type { NodeExecution, NodeResult, RootClient } from "../engine";
import type { RunIdentity } from "../identity";
import { NodeError, done, evaluateArgs } from "./value";

export const MAX_SQL_ROWS = 1_000;
export const MIN_SQL_TIMEOUT_MS = 100;
export const MAX_SQL_TIMEOUT_MS = 30_000;
/** 装满一张 10 万行的表约需 150 MB，留出关联几张大表的余量 */
const MEMORY_MB = 512;

export type OaQueryOptions = { client?: RootClient; maxRows?: number; timeoutMs?: number; signal?: AbortSignal };
/** truncated：结果多于 maxRows，只给出前面的行 */
export type OaQueryResult = { rows: Record<string, unknown>[]; rowCount: number; truncated: boolean };

const disabledProblem = () => (process.env.WORKFLOW_SQL_OA === "off" ? "查询 OA 数据的功能已停用，请联系管理员" : null);

function limitsProblem(maxRows: number, timeoutMs: number): string | null {
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_SQL_ROWS) return `行数上限应为 1 到 ${MAX_SQL_ROWS} 的整数`;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_SQL_TIMEOUT_MS || timeoutMs > MAX_SQL_TIMEOUT_MS) return `超时应为 ${MIN_SQL_TIMEOUT_MS} 到 ${MAX_SQL_TIMEOUT_MS} 毫秒的整数`;
  return null;
}

function paramsProblem({ params }: OaStatement, given: readonly string[]): string | null {
  const missing = params.find((p) => !given.includes(p));
  if (missing) return `参数 :${missing} 还没有绑定`;
  const extra = given.find((p) => !params.includes(p));
  return extra === undefined ? null : `语句里没有参数 :${extra}`;
}

/** 以 identity 的权限与数据范围执行一条只读查询。日期是 UTC 的 ISO 文本，是否类的列是 1 或 0 */
export async function runOaQuery(identity: RunIdentity, statement: string, params: Record<string, unknown>, opts: OaQueryOptions = {}): Promise<OaQueryResult> {
  const { client = db, maxRows = 200, timeoutMs = 5_000, signal } = opts;
  const off = disabledProblem();
  if (off) throw new NodeError("node_not_available", off);
  if (!hasPermission(identity.permissions, "workflow:manage")) throw new NodeError("permission_denied", "运行身份缺少权限 workflow:manage");

  const parsed = parse(statement);
  const problem = limitsProblem(maxRows, timeoutMs) ?? paramsProblem(parsed, Object.keys(params));
  if (problem) throw new NodeError("node_failed", problem);
  for (const [name, v] of Object.entries(params)) {
    if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw new NodeError("node_failed", `参数 :${name} 只能是文本、数字、是否或空值`);
  }

  await assertTablesAllowed(client, identity, parsed.tables);
  const tables = await loadTables(client, identity, parsed.tables, signal);
  const result = await execute({ kind: "memory", tables, sql: parsed.sql, params, maxRows }, timeoutMs, signal);
  const output = { rows: result.rows, rowCount: result.rows.length, truncated: result.truncated };
  if (utf8Bytes(JSON.stringify(output)) > MAX_NODE_PAYLOAD_BYTES) throw tooLarge();
  return output;
}

function parse(statement: string): OaStatement {
  try {
    return parseOaStatement(statement);
  } catch (e) {
    throw e instanceof SqlStatementError ? new NodeError("node_failed", e.message) : e;
  }
}

const tooLarge = () => new NodeError("payload_too_large", `查询结果超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB，请减少列或行数`);
const stopped = () => new NodeError("node_failed", "运行已停止，查询没有完成");

async function execute(payload: object, timeoutMs: number, signal: AbortSignal | undefined): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  try {
    return (await runInChild("workflow-sql", payload, { timeoutMs, maxOutputBytes: 2 * MAX_NODE_PAYLOAD_BYTES, memoryMb: MEMORY_MB, signal })) as { rows: Record<string, unknown>[]; truncated: boolean };
  } catch (e) {
    if (!(e instanceof SandboxError)) throw e;
    if (e.code === "output_limit") throw tooLarge();
    throw e.code === "aborted" ? stopped() : new NodeError("node_failed", e.message);
  }
}

// ───────────── 权限与行范围 ─────────────

const permissionsOf = (tables: readonly OaTableName[]): Permission[] => [...new Set(tables.flatMap((t) => OA_TABLES[t].permission ?? []))];

async function assertTablesAllowed(client: RootClient, identity: RunIdentity, tables: readonly OaTableName[]): Promise<void> {
  const required = permissionsOf(tables);
  const disabled = required.length ? await getDisabledApps(client) : null;
  for (const p of required) {
    const app = moduleOfPermission(p);
    if (app && disabled?.has(app)) throw new NodeError("app_disabled", `「${appName(app)}」应用已停用`);
    if (!hasPermission(identity.permissions, p)) throw new NodeError("permission_denied", `运行身份缺少权限 ${p}`);
  }
}

type Page = { select: Record<string, true>; take: number };

/** 应收应付随客户范围：受限的身份看不到没有挂客户的应付 */
async function invoiceWhere(client: RootClient, viewer: ScopeSubject): Promise<Prisma.InvoiceWhereInput> {
  const customer = await customerScopeWhere(client, viewer);
  return Object.keys(customer).length ? { customer } : {};
}

/** 各表的可见行，与对应页面的范围相同 */
const READERS: Record<OaTableName, (client: RootClient, viewer: ScopeSubject, page: Page) => Promise<object[]>> = {
  oa_project: async (c, v, page) => c.project.findMany({ ...page, where: await projectScopeWhere(c, v) }),
  // 独立任务是私密的，不开放
  oa_task: async (c, v, page) => c.task.findMany({ ...page, where: { AND: [{ projectId: { not: null } }, await taskVisibleWhere(c, v)] } }),
  oa_customer: async (c, v, page) => c.customer.findMany({ ...page, where: await customerScopeWhere(c, v) }),
  oa_opportunity: async (c, v, page) => c.opportunity.findMany({ ...page, where: await opportunityScopeWhere(c, v) }),
  oa_sales_order: async (c, v, page) => c.salesOrder.findMany({ ...page, where: await salesScopeWhere(c, v) }),
  oa_invoice: async (c, v, page) => c.invoice.findMany({ ...page, where: await invoiceWhere(c, v) }),
  oa_payment: async (c, v, page) => c.payment.findMany({ ...page, where: { invoice: await invoiceWhere(c, v) } }),
  oa_inventory: async (c, v, page) => c.inventory.findMany({ ...page, where: { warehouse: await warehouseScopeWhere(c, v) } }),
  oa_product: (c, _v, page) => c.product.findMany(page),
  oa_user: (c, _v, page) => c.user.findMany({ ...page, where: { isBot: false } }),
};

async function loadTables(client: RootClient, identity: RunIdentity, names: readonly OaTableName[], signal: AbortSignal | undefined) {
  const user = await client.user.findUnique({ where: { id: identity.userId }, select: { departmentId: true, active: true, isBot: true } });
  if (!user?.active || user.isBot) throw new NodeError("permission_denied", "运行身份的账号已停用或不可用");
  const viewer: ScopeSubject = { id: identity.userId, departmentId: user.departmentId, dataScopes: identity.dataScopes };
  const hidden = names.some((n) => OA_TABLES[n].members.length) ? await hiddenBotUserIds(client, viewer) : new Set<unknown>();

  const tables: { name: string; columns: readonly string[]; rows: unknown[][] }[] = [];
  // 逐张读，免得同时占用几份大表的内存；执行器与实时服务同进程，每张表之间让出一次
  for (const name of names) {
    await yieldToEvents();
    if (signal?.aborted) throw stopped();
    const { columns, members, label } = OA_TABLES[name];
    const found = await READERS[name](client, viewer, { select: Object.fromEntries(columns.map((c) => [c, true])), take: MAX_OA_TABLE_ROWS + 1 });
    if (found.length > MAX_OA_TABLE_ROWS) throw new NodeError("node_failed", `${name}（${label}）可见的数据超过 ${MAX_OA_TABLE_ROWS.toLocaleString("en-US")} 行，无法查询，没有返回部分结果`);
    const value = (row: Record<string, unknown>, c: string) => (members.includes(c) && hidden.has(row[c]) ? null : row[c]);
    tables.push({ name, columns, rows: found.map((row) => columns.map((c) => value(row as Record<string, unknown>, c))) });
  }
  await yieldToEvents();
  if (signal?.aborted) throw stopped();
  return tables;
}

async function hiddenBotUserIds(client: RootClient, viewer: ScopeSubject): Promise<Set<unknown>> {
  const bots = await client.user.findMany({ where: { isBot: true }, select: { id: true } });
  return new Set((await loadHiddenOrcaVirtualUsers(client, viewer, bots.map((b) => b.id))).keys());
}

// ───────────── 节点 ─────────────

export type SqlOaNode = {
  id: string;
  type: "sql";
  /** params：参数名与求值的表达式 */
  config: { source: "oa"; statement: string; params: { key: string; value: string }[]; maxRows: number; timeoutMs: number };
};
type Input = { statement: string; params: Record<string, unknown>; maxRows: number; timeoutMs: number };

/** 语句不合法时由 validate 说明原因，这里只给出基本权限 */
function requires({ config }: SqlOaNode): readonly Permission[] {
  try {
    return ["workflow:manage", ...permissionsOf(parseOaStatement(config.statement).tables)];
  } catch (e) {
    if (e instanceof SqlStatementError) return ["workflow:manage"];
    throw e;
  }
}

function validate({ config }: SqlOaNode): string | null {
  const off = disabledProblem() ?? limitsProblem(config.maxRows, config.timeoutMs);
  if (off) return off;
  const names = config.params.map((p) => p.key);
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  if (repeated !== undefined) return `参数 :${repeated} 重复`;
  try {
    return paramsProblem(parseOaStatement(config.statement), names);
  } catch (e) {
    if (e instanceof SqlStatementError) return e.message;
    throw e;
  }
}

/** 形状与 NodeAdapter 相同；schema 加入 sql 节点后可以直接放进 NODE_ADAPTERS */
export const sqlOaNode = {
  effect: () => "read" as const,
  requires,
  validate,
  resolveInput: ({ config }: SqlOaNode, scope: ExpressionContext): Input => ({ statement: config.statement, params: evaluateArgs(config.params, scope), maxRows: config.maxRows, timeoutMs: config.timeoutMs }),
  async execute({ client, input, identity, signal }: Pick<NodeExecution, "client" | "input" | "identity" | "signal">): Promise<NodeResult> {
    const { statement, params, maxRows, timeoutMs } = input as Input;
    return done(await runOaQuery(identity, statement, params, { client, maxRows, timeoutMs, signal }));
  },
};
