/**
 * 流程定义 JSON 的结构。只管形状：允许没填完的草稿（空表达式、空提示词），是否完整由 validate.ts 判断。
 *
 * - 名称里带「表达式」的字段是一段表达式；带「模板」的是文字夹 {{ 表达式 }}。
 * - 键值一律用 [{ key, value }] 数组，不用对象，避免 __proto__ 之类的键。
 * - 循环是容器节点：循环体节点的 parentId 指向它，连线只连同一层的节点，没有回边。
 */
import { z } from "zod";
import { ACTION_MODULES } from "./action-modules";
import { isReservedKey } from "./expression/ast";
import { MAX_AI_TIMEOUT_SEC, MAX_DEFINITION_BYTES, MAX_DEFINITION_DEPTH, MAX_ISSUES, MAX_STATUS_BRANCHES } from "./limits";
import { MAX_JS_CODE_LENGTH } from "../js-node-shared";
import { MAX_STATEMENT_LENGTH } from "../sql-node-shared";
import type { ValidationIssue, ValidationResult } from "./types";

export const SCHEMA_VERSION = 1;
/** 条件节点「否则」、HTTP 状态码分支「其他」出口的 sourceHandle */
export const ELSE_HANDLE = "else";

const nodeId = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "只能用字母、数字和下划线，不能以数字开头，最长 64 个字符")
  .refine((s) => !isReservedKey(s), "不能使用保留名称");
/** 字段名可用中文，在表达式里直接写 nodes.a.标题 */
export const fieldKey = z
  .string()
  .regex(/^[\p{L}_][\p{L}\p{N}_]{0,63}$/u, "只能用文字、数字和下划线，不能以数字开头，最长 64 个字符")
  .refine((s) => !isReservedKey(s), "不能使用保留名称");
const label = z.string().max(200);
const expression = z.string();
const template = z.string();

export type TypeDecl = { type: "string" | "number" | "boolean" | "any" } | { type: "array"; items: TypeDecl } | { type: "object"; fields: { key: string; type: TypeDecl }[] };

export const typeDecl: z.ZodType<TypeDecl> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.strictObject({ type: z.enum(["string", "number", "boolean", "any"]) }),
    z.strictObject({ type: z.literal("array"), items: typeDecl }),
    z.strictObject({ type: z.literal("object"), fields: z.array(z.strictObject({ key: fieldKey, type: typeDecl })) }),
  ]),
);

const branchId = nodeId.refine((s) => s !== ELSE_HANDLE, "不能使用保留名称");

const args = z.array(z.strictObject({ key: fieldKey, value: expression }));
/** 脚本与 SQL 里用的变量名，不能用中文 */
const variables = z.array(z.strictObject({ key: nodeId, value: expression }));
/** params：语句里 :名称 绑定的值。上限见 sql-node-shared.ts */
const sqlQuery = { statement: z.string().max(MAX_STATEMENT_LENGTH), params: variables, maxRows: z.int(), timeoutMs: z.int() };

const node = <T extends string, C extends z.ZodType>(type: T, config: C) =>
  z.strictObject({
    id: nodeId,
    type: z.literal(type),
    name: label,
    /** 所在的循环节点 */
    parentId: nodeId.optional(),
    /**
     * 用在并行汇聚的节点上：汇入的某个分支失败时怎么办。stop（默认）终止运行；continue 等其他分支走完，用成功的分支继续，
     * 全部分支都失败才终止。结果不明、身份与权限问题不受它影响，一律终止。
     */
    onBranchFailure: z.enum(["stop", "continue"]).optional(),
    position: z.strictObject({ x: z.number(), y: z.number() }),
    /** 画布上的尺寸，循环容器用 */
    size: z.strictObject({ width: z.number().positive(), height: z.number().positive() }).optional(),
    config,
  });

const nodeSchema = z.discriminatedUnion("type", [
  /** 输出：各字段；选填字段没填时为 null */
  node("start", z.strictObject({ fields: z.array(z.strictObject({ key: fieldKey, label: label.optional(), type: typeDecl, required: z.boolean() })) })),
  node("end", z.strictObject({ outputs: args })),
  /** 输出：text，或声明的字段 */
  node(
    "ai",
    z.strictObject({
      /** agent：复用内置助手；direct：直选模型服务，不经过助手。空为 agent（以前的定义都没有这一项） */
      mode: z.enum(["agent", "direct"]).optional(),
      /** 使用的助手（AiAgent.id），只用于 agent。草稿可以先不选，运行前必须选 */
      agentId: z.string().max(200).optional(),
      /** 直选的模型服务（AiProvider.id），只用于 direct。草稿可以先不选，运行前必须选 */
      providerId: z.string().max(200).optional(),
      /** 当前模式用的模型；空为助手或服务的默认模型 */
      modelId: z.string().optional(),
      /** 另一种模式选过的模型，切换时与 modelId 对调（ai-mode.ts）。只留在草稿里，不送审 */
      otherModelId: z.string().max(200).optional(),
      system: template.optional(),
      prompt: template,
      /** 输出的 token 上限，含模型的思考部分；空为服务默认（Anthropic 为 4096）。模型支持的上限在运行时检查 */
      maxTokens: z.int().positive().optional(),
      /** 空为助手自己的温度，直选时为服务默认；不接受温度的模型会忽略 */
      temperature: z.number().min(0).max(2).optional(),
      /** 每次调用模型的时限（秒），修正重试另计；空为 DEFAULT_AI_TIMEOUT_SEC */
      timeoutSec: z.int().positive().max(MAX_AI_TIMEOUT_SEC).optional(),
      output: z.discriminatedUnion("mode", [
        z.strictObject({ mode: z.literal("text") }),
        z.strictObject({ mode: z.literal("fields"), fields: z.array(z.strictObject({ key: fieldKey, label: label.optional(), type: typeDecl })) }),
      ]),
    }),
  ),
  /** 从上到下取第一个成立的分支，都不成立走 else。输出：branch（所走分支的 id） */
  node(
    "condition",
    z.strictObject({ branches: z.array(z.strictObject({ id: branchId, label, when: expression })) }),
  ),
  node("transform", z.strictObject({ fields: z.array(z.strictObject({ key: fieldKey, type: typeDecl, value: expression })) })),
  /**
   * 体内可用 loops.<id>.index；遍历另有 item，条件循环另有 previous（上一轮的 result，第一轮为 null）。
   * result 在每轮结束时求值。输出：count，以及遍历的 results（数组）或条件循环的 last。
   */
  node(
    "loop",
    z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("forEach"), items: expression, result: expression }),
      /** 至少执行一轮；每轮结束后 continueWhen 成立才继续 */
      z.strictObject({ mode: z.literal("while"), continueWhen: expression, maxIterations: z.int().positive(), result: expression }),
    ]),
  ),
  /**
   * OA 动作。读写属性、参数与输出由动作目录决定，不写在定义里。
   * module 是节点所属的业务模块，只影响名称与可选动作；存量节点没有，不能给默认值：补上会改变已发布版本的内容哈希
   */
  node("action", z.strictObject({ module: z.enum(ACTION_MODULES).optional(), actionKey: z.string().max(200), args })),
  // 以下为阶段 B 节点
  /** 输出：status、contentType、body（JSON 响应为解析后的值） */
  node(
    "http",
    z.strictObject({
      /** 管理员登记的 HTTP 连接（WorkflowConnection.id）。草稿可以先不选，运行前必须选 */
      connectionId: z.string().max(200).optional(),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      /** 以 / 开头、相对连接基础地址的路径与查询串 */
      url: template,
      headers: z.array(z.strictObject({ key: z.string().max(200), value: template })),
      body: template,
      /**
       * 有这一项（可以是空列表）就按状态码分支：2xx 走不带 sourceHandle 的「成功」，其他状态码走匹配的那条（matchStatusBranch），
       * 都不匹配走 else。没有这一项时非 2xx 直接失败。status 是 404 这样的状态码，或 4xx、5xx；草稿可以先空着。
       */
      statusBranches: z.array(z.strictObject({ id: branchId, status: z.string().max(10) })).max(MAX_STATUS_BRANCHES).optional(),
      /** 有这一项时试运行不发请求，用它当作对方的响应；正式运行不看。status 为 0 表示还没填 */
      simulation: z.strictObject({ status: z.int(), body: z.string() }).optional(),
    }),
  ),
  // 以下节点的输出类型未定，按 any 处理
  node("mcp", z.strictObject({ serverId: z.string().max(200), toolName: z.string().max(200), args })),
  /** pin：草稿固定的 Skill 修订，skillId 与节点的不同时无效；没有时用最新修订（editor/skill-pin.ts） */
  node("skill", z.strictObject({ skillId: z.string().max(200), args, pin: z.strictObject({ skillId: z.string().max(200), revision: z.int().positive() }).optional() })),
  node(
    "approval",
    z.strictObject({
      flowKey: z.string().max(200),
      title: template,
      args,
      /** 从发起审批算起。不设则一直等；与 onTimeout 一起设 */
      timeoutHours: z.int().positive().optional(),
      /** 到期后审批单撤回，然后：走「超时」出口、按驳回处理，或让节点失败 */
      onTimeout: z.enum(["timeout", "reject", "fail"]).optional(),
      /** 试运行时模拟的结果，默认通过。正式运行不理会 */
      trialResult: z.enum(["approved", "rejected", "timeout"]).optional(),
    }),
  ),
  /** main(input) 的返回值就是输出。inputs：input 里的各个字段 */
  node("js", z.strictObject({ code: z.string().max(MAX_JS_CODE_LENGTH), inputs: variables, timeoutMs: z.int(), memoryMb: z.int() })),
  /** 输出：rows、rowCount、truncated；外部数据库的写入另有 affectedRows。保存与送审要求 workflow:manage（server/access.ts） */
  node(
    "sql",
    z.discriminatedUnion("source", [
      /** OA 自己的数据，只读，按运行身份的权限与数据范围 */
      z.strictObject({ source: z.literal("oa"), ...sqlQuery }),
      /** databaseId：管理员登记的外部数据库（WorkflowDatabase.id）。草稿可以先不选，运行前必须选 */
      z.strictObject({ source: z.literal("external"), databaseId: z.string().max(200).nullable(), ...sqlQuery }),
    ]),
  ),
  /** 时长或时刻，见 delay.ts。输出：until */
  node(
    "delay",
    z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("duration"), amount: z.number(), unit: z.enum(["minute", "hour", "day"]) }),
      z.strictObject({ mode: z.literal("until"), until: expression }),
    ]),
  ),
  /** 运行另一个流程的已发布版本。workflowId 草稿可以先不选，运行前必须选。输出：status、runId、output（子流程的输出） */
  node("subflow", z.strictObject({ workflowId: z.string().max(200).optional(), args })),
]);

const edgeSchema = z.strictObject({
  id: z.string().min(1).max(200),
  source: nodeId,
  target: nodeId,
  /** 条件节点的分支 id 或 else；开启了状态码分支的 HTTP 节点同样是规则 id 或 else，成功不填；审批、OA 写动作、Skill 与子流程「未通过」时走的连线为 rejected，审批超时的为 timeout（exits.ts）；其余不填 */
  sourceHandle: z.string().max(200).nullish(),
});

const definitionSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  nodes: z.array(nodeSchema),
  edges: z.array(edgeSchema),
});

export type WorkflowDefinition = z.infer<typeof definitionSchema>;
export type WorkflowNode = WorkflowDefinition["nodes"][number];
export type WorkflowNodeType = WorkflowNode["type"];
export type WorkflowEdge = WorkflowDefinition["edges"][number];

export const NODE_TYPES = new Set<unknown>(nodeSchema.options.map((o) => o.shape.type.value));

export const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

const fail = (issue: ValidationIssue): ValidationResult => ({ ok: false, issues: [issue] });
const tooLarge = () => fail({ code: "definition_too_large", message: `流程定义超过 ${MAX_DEFINITION_BYTES / 1024} KB` });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** 逐层展开，不递归 */
function tooDeep(root: unknown): boolean {
  let level = [root].filter(isObject);
  for (let depth = 0; level.length; depth++) {
    if (depth > MAX_DEFINITION_DEPTH) return true;
    level = level.flatMap((o) => Object.values(o).filter(isObject));
  }
  return false;
}

/** 把 zod 的路径换成 nodeId / edgeId + 字段 */
function locate(raw: Record<string, unknown>, path: readonly PropertyKey[]): Pick<ValidationIssue, "nodeId" | "edgeId" | "field"> {
  const join = (p: readonly PropertyKey[]) => (p.length ? { field: p.map(String).join(".") } : {});
  const [list, index, ...rest] = path;
  if ((list === "nodes" || list === "edges") && typeof index === "number") {
    const item = (raw[list] as unknown[])[index];
    const id = isObject(item) ? item.id : null;
    if (typeof id === "string") return { ...(list === "nodes" ? { nodeId: id } : { edgeId: id }), ...join(rest) };
  }
  return join(path);
}

/** 检查大小、版本与形状 */
export function parseDefinition(raw: unknown): ValidationResult {
  if (!isObject(raw) || Array.isArray(raw)) return fail({ code: "invalid_schema", message: "流程定义必须是 JSON 对象" });
  if (tooDeep(raw)) return fail({ code: "invalid_schema", message: "流程定义嵌套过深" });
  if (utf8Bytes(JSON.stringify(raw)) > MAX_DEFINITION_BYTES) return tooLarge();
  if (raw.schemaVersion !== SCHEMA_VERSION) return fail({ code: "unsupported_version", field: "schemaVersion", message: `不支持的流程定义版本，当前版本为 ${SCHEMA_VERSION}` });
  const parsed = definitionSchema.safeParse(raw, { error: (i) => (i.code === "unrecognized_keys" ? `包含无法识别的字段：${i.keys.join("、")}` : "缺少该字段，或类型、取值不正确") });
  if (parsed.success) return { ok: true, issues: [], definition: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.slice(0, MAX_ISSUES).map((i) => {
      const at = locate(raw, i.path);
      const node = i.path.length === 3 && i.path[0] === "nodes" && i.path[2] === "type" ? (raw.nodes as Record<string, unknown>[])[i.path[1] as number] : null;
      if (node && !NODE_TYPES.has(node.type)) return { code: "unknown_node_type", message: "未知的节点类型", ...at };
      return { code: "invalid_schema", message: i.message, ...at };
    }),
  };
}

/** 解析数据库或请求里的 JSON 文本；先看长度再解析 */
export function parseDefinitionJson(text: string): ValidationResult {
  if (utf8Bytes(text) > MAX_DEFINITION_BYTES) return tooLarge();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail({ code: "invalid_schema", message: "流程定义不是合法的 JSON" });
  }
  return parseDefinition(raw);
}
