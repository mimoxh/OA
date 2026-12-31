/**
 * SQL 节点查询与写入外部数据库。语句先检查，再在子进程里执行；参数只由驱动绑定。
 *
 * - 查询始终在只读事务（SQLite 为只读打开）里执行，读写连接也一样。
 * - 写入要有审批通过的版本，在一个事务里执行；试运行只检查，不连接数据库。
 * - 数据库明确报错时写入已回滚，记为失败；写入发出后断线、超时没有结果，记为「结果不明」，不自动重试。
 *   数据库按时取消了语句的，也已回滚。没有事务的表（如 MyISAM）不能回滚。
 * - 报错会显示给没有管理权限的人，不带密码、账号与地址。
 * - 设 WORKFLOW_SQL_EXTERNAL=off 停用。
 */
import "server-only";
import type { ResolveHost } from "@/lib/im/webhook-crypto";
import type { ExpressionContext } from "../../core/expression";
import { WorkflowOutboundError } from "../../connect/outbound";
import { MAX_NODE_PAYLOAD_BYTES } from "../../core/limits";
import { utf8Bytes } from "../../core/schema";
import { SandboxError, runInChild } from "../../sandbox/child";
import { ExternalTargetError, resolveDatabaseHost, resolveSqliteFile } from "../../sql/external-target";
import { SqlStatementError, bindStatement, paramsProblem, statementEffect, validateExternalStatement, type SqlAccessMode } from "../../sql/statement";
import type { NodeExecution, NodeResult, RootClient } from "../engine";
import { assertApproved } from "./http";
import { limitsProblem } from "./sql";
import { NodeError, done, evaluateArgs } from "./value";

/** 登记的外部数据库，密码已解密。只在执行时读取，不要存进节点输入 */
export type ExternalDatabase = { accessMode: SqlAccessMode } & (
  | { kind: "sqlite"; file: string }
  /** tls：加密并校验证书与主机名；ca：额外信任的 CA 证书（PEM） */
  | { kind: "postgres" | "mysql"; host: string; port: number; database: string; username: string; password: string; tls: boolean; ca?: string; allowPrivateNetwork: boolean }
);
export type ExternalQueryOptions = { maxRows?: number; timeoutMs?: number; signal?: AbortSignal; dryRun?: boolean; resolve?: ResolveHost };
/**
 * affectedRows 只有写入才有，rows 是 RETURNING 的结果。simulated：试运行，没有执行。
 * 超过 2^53 的整数与 DECIMAL 是文本，二进制是 Base64，日期是文本。
 */
export type ExternalQueryResult = { rows: Record<string, unknown>[]; rowCount: number; truncated: boolean; affectedRows?: number; simulated?: true };

const MEMORY_MB = 256;
/** 启动、排队、连接，以及等数据库取消语句的余量；子进程自己会先按 timeoutMs 结束 */
const OVERHEAD_MS = 75_000;

const disabledProblem = () => (process.env.WORKFLOW_SQL_EXTERNAL === "off" ? "查询外部数据库的功能已停用，请联系管理员" : null);
const tooLarge = () => new NodeError("payload_too_large", `结果超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB，请减少列或行数`);
const unknownOutcome = (reason: string) => new NodeError("outcome_unknown", `结果不明：写入已发出，但没有得到结果（${reason}）。请到对方数据库核对后再处理`);
const stopped = () => new NodeError("node_failed", "运行已停止，语句没有执行");

const failed = (e: unknown) => (e instanceof SqlStatementError || e instanceof ExternalTargetError || e instanceof WorkflowOutboundError ? new NodeError("node_failed", e.message) : e);

/** 执行一条语句。target 由调用方从登记的数据库读出 */
export async function runExternalQuery(target: ExternalDatabase, statement: string, params: Record<string, unknown>, opts: ExternalQueryOptions = {}): Promise<ExternalQueryResult> {
  const { maxRows = 200, timeoutMs = 5_000, signal, dryRun, resolve } = opts;
  const off = disabledProblem();
  if (off) throw new NodeError("node_not_available", off);
  const limits = limitsProblem(maxRows, timeoutMs);
  if (limits) throw new NodeError("node_failed", limits);

  let write: boolean;
  let task: object;
  try {
    const parsed = validateExternalStatement(statement, target.accessMode, target.kind);
    write = parsed.write;
    const { sql, values } = bindStatement(parsed, target.kind, params);
    task = { kind: target.kind, ...(await connectionOf(target, resolve)), sql, params: values, write, maxRows, runMs: timeoutMs, maxBytes: MAX_NODE_PAYLOAD_BYTES };
  } catch (e) {
    throw failed(e);
  }
  if (write && dryRun) return { simulated: true, rows: [], rowCount: 0, truncated: false, affectedRows: 0 };
  if (signal?.aborted) throw stopped();

  let result: { rows: Record<string, unknown>[]; truncated: boolean; affectedRows?: number };
  try {
    result = (await runInChild("workflow-sql", task, { timeoutMs: timeoutMs + OVERHEAD_MS, maxOutputBytes: 4 * MAX_NODE_PAYLOAD_BYTES, memoryMb: MEMORY_MB, signal, finishOnceStarted: write })) as typeof result;
  } catch (e) {
    if (!(e instanceof SandboxError)) throw e;
    // failed 与 output_limit 是子进程确认没有写入后报告的
    if (write && e.started && e.code !== "failed" && e.code !== "output_limit") throw unknownOutcome(e.message);
    if (e.code === "output_limit") throw tooLarge();
    throw e.code === "aborted" ? stopped() : new NodeError("node_failed", e.message);
  }
  const { rows, truncated, affectedRows } = result;
  const output = { rows, rowCount: rows.length, truncated, ...(write ? { affectedRows } : {}) };
  // 写入的结果已在提交前检查过大小，这里不能再报错
  if (!write && utf8Bytes(JSON.stringify(output)) > MAX_NODE_PAYLOAD_BYTES) throw tooLarge();
  return output;
}

async function connectionOf(target: ExternalDatabase, resolve: ResolveHost | undefined): Promise<object> {
  if (target.kind === "sqlite") return { file: resolveSqliteFile(target.file) };
  const { port, database, username, password, tls, ca } = target;
  const { host, addresses } = await resolveDatabaseHost(target, { resolve });
  // 子进程收不了函数，只传检查过的地址
  return { connection: { host, addresses: addresses.map((a) => a.address), port, database, user: username, password, ssl: tls, ca } };
}

// ───────────── 节点 ─────────────

export type SqlExternalNode = {
  id: string;
  type: "sql";
  /** params：参数名与求值的表达式 */
  config: { source: "external"; databaseId: string | null; statement: string; params: { key: string; value: string }[]; maxRows: number; timeoutMs: number };
};
type Input = { databaseId: string; statement: string; params: Record<string, unknown>; maxRows: number; timeoutMs: number };
type Execution = Pick<NodeExecution, "client" | "input" | "run" | "signal"> & { node: SqlExternalNode };

function validate({ config }: SqlExternalNode): string | null {
  const problem = disabledProblem() ?? (config.databaseId ? limitsProblem(config.maxRows, config.timeoutMs) : "请选择外部数据库");
  if (problem) return problem;
  const names = config.params.map((p) => p.key);
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  if (repeated !== undefined) return `参数 :${repeated} 重复`;
  // 这时还不知道是哪种数据库、能不能写，只要有一种能接受就放行；执行前按登记的再查一次
  let message: string | null = null;
  for (const dialect of ["postgres", "mysql", "sqlite"] as const) {
    try {
      return paramsProblem(validateExternalStatement(config.statement, "READ_WRITE", dialect).params, names);
    } catch (e) {
      if (!(e instanceof SqlStatementError)) throw e;
      message ??= e.message;
    }
  }
  return message;
}

/**
 * load 按编号读出登记的数据库，不存在或已停用时返回 null；正式使用时传 connect/databases.ts 的 loadExternalDatabase。
 * 形状与 NodeAdapter 相同；schema 加入 sql 节点后按 config.source 与 sqlOaNode 二选一。
 */
export function externalSqlNode(load: (client: RootClient, databaseId: string) => Promise<ExternalDatabase | null>) {
  const run = async ({ client, input, signal }: Execution, dryRun: boolean): Promise<NodeResult> => {
    const { databaseId, statement, params, maxRows, timeoutMs } = input as Input;
    const off = disabledProblem();
    if (off) throw new NodeError("node_not_available", off);
    const target = await load(client, databaseId).catch((e: unknown) => {
      throw failed(e);
    });
    if (!target) throw new NodeError("node_failed", "外部数据库不存在或已停用");
    return done(await runExternalQuery(target, statement, params, { maxRows, timeoutMs, signal, dryRun }));
  };
  return {
    effect: ({ config }: SqlExternalNode) => statementEffect(config.statement),
    validate,
    resolveInput: ({ config }: SqlExternalNode, scope: ExpressionContext): Input => ({ databaseId: config.databaseId!, statement: config.statement, params: evaluateArgs(config.params, scope), maxRows: config.maxRows, timeoutMs: config.timeoutMs }),
    async execute(x: Execution): Promise<NodeResult> {
      if (statementEffect((x.input as Input).statement) === "write") await assertApproved(x);
      return run(x, false);
    },
    dryRun: (x: Execution): Promise<NodeResult> => run(x, true),
  };
}
