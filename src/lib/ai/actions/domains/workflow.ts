/**
 * 工作流动作：AI 替提问人查看、修改、送审与运行流程。权限、遮蔽与修订号加锁都在 @/lib/workflow/server 的服务里，这里只判级与组织卡片。
 *
 * - 修改草稿：本人独占（没有其他成员）为 L1，可撤销；有其他成员为 L2。新建草稿为 L2。送审与正式运行为 L3。
 * - 流程不能用这些动作改自己或别的流程：动作节点、复合计划与无人值守自动执行都不含它们（catalog.ts 的 WORKFLOW_TOOL_ACTIONS），
 *   以工作流的身份调用时由网关拒绝。
 * - 服务按需加载：流程的节点又经网关调用动作，静态引用会形成循环。
 */
import { z } from "zod";
import type { db, DbClient } from "@/lib/db";
import { hasPermission, type Permission } from "@/lib/permissions";
import { actionModuleGuide } from "@/lib/workflow/core/action-modules";
import { WORKFLOW_DESCRIPTION_MAX, WORKFLOW_NAME_MAX, WORKFLOW_RUN_STATUS, type WorkflowStatus } from "@/lib/workflow/definitions-shared";
import { workflowHref } from "@/lib/workflow/href";
import { PUBLISH_NOTE_MAX, sideEffectKind } from "@/lib/workflow/publish-shared";
import type { PublishMode } from "@/lib/workflow/publish-tier";
import { RUN_TRIGGER_FILTERS } from "@/lib/workflow/run-filter";
import type { DraftPatchResult } from "@/lib/workflow/server/tools";
import { WORKFLOW_TOOL_ACTIONS } from "../catalog";
import { defineReadAction, defineWriteAction, type ActionContext, type ActionDef } from "../types";
import { allowed, clip, hasReceiptChannel, iso, limitField, names, requireAccess, ToolDenied } from "./common";

export { WORKFLOW_TOOL_ACTIONS };

const tools = () => import("@/lib/workflow/server/tools");
const definitions = () => import("@/lib/workflow/server/definitions");

// ───────────── 权限与错误 ─────────────

const guard = (perm: Permission) => (ctx: ActionContext) => {
  try {
    if (!hasPermission(ctx.user.permissions, "ai:use")) throw new ToolDenied("当前用户没有「AI 助手」的使用权限");
    requireAccess(ctx, "workflow:view", "workflow", "工作流");
    requireAccess(ctx, perm, "workflow", "工作流", "操作");
  } catch (e) {
    throw e instanceof ToolDenied ? new ToolDenied(e.message, { code: "forbidden" }) : e;
  }
};
const can = (ctx: ActionContext, perm: Permission) => ctx.source !== "workflow" && hasPermission(ctx.user.permissions, "ai:use") && allowed(ctx, "workflow:view", "workflow") && allowed(ctx, perm, "workflow");
const canWrite = (perm: Permission) => (ctx: ActionContext) => hasReceiptChannel(ctx) && can(ctx, perm);

const ISSUES_MAX = 10;

/** 服务的预期错误转成给模型和用户看的原因。withCode：给模型的带上错误码与逐条问题。REST API 用 detail 里的 */
async function explained<T>(fn: () => Promise<T>, withCode: boolean): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const { WorkflowAccessError, WorkflowDefinitionError, redactText } = await tools();
    if (!(e instanceof WorkflowAccessError || e instanceof WorkflowDefinitionError)) throw e;
    const issues = e instanceof WorkflowDefinitionError ? e.issues.slice(0, ISSUES_MAX) : [];
    const more = (withCode ? issues : []).map((i) => `- ${[i.nodeId ?? i.edgeId, i.field].filter(Boolean).join(" ")}：${i.message}`);
    throw new ToolDenied(redactText([withCode ? `${e.message}（${e.code}）` : e.message, ...more].join("\n")), {
      code: e.code,
      reason: redactText(e.message),
      issues: issues.map(({ nodeId, edgeId, field, message }) => ({ nodeId, edgeId, field, message: redactText(message) })),
    });
  }
}

/** 本人是所有者，且没有加过任何成员 */
const isSoleOwner = async (client: DbClient, userId: string, workflowId: string) => !!(await client.workflow.findFirst({ where: { id: workflowId, ownerId: userId, members: { none: {} } }, select: { id: true } }));

/** 网关在自己的事务里执行动作，服务则自己开事务：让服务直接用网关的事务，一起成功或一起回滚 */
export function joinTransaction(tx: DbClient): typeof db {
  return new Proxy(tx, { get: (target, key) => (key === "$transaction" ? (fn: (tx: DbClient) => unknown) => fn(tx) : Reflect.get(target, key)) }) as typeof db;
}

// ───────────── 结果大小 ─────────────

/** 工具结果超过这个长度会被调用方直接截断，截断后不是合法 JSON（见 ../../runtime.ts 与 ../../mcp.ts） */
const RESULT_MAX = 12_000;
/** 截短的文字与列表以它结尾。带着它的内容不能写回草稿 */
export const CUT = "…[已截断]";
/** 依次收紧：每段文字的字数、每个列表的项数 */
const CUTS = [[4000, 200], [1000, 100], [300, 50], [80, 20], [40, 5]] as const;

/** 放得下时原样返回，否则截短并标 truncated */
function fit(value: object): object {
  if (JSON.stringify(value).length <= RESULT_MAX) return value;
  for (const [chars, items] of CUTS) {
    const cut = (v: unknown): unknown => {
      if (typeof v === "string") return v.length > chars ? v.slice(0, chars).replace(/[\uD800-\uDBFF]$/, "") + CUT : v;
      if (Array.isArray(v)) return [...v.slice(0, items).map(cut), ...(v.length > items ? [CUT] : [])];
      return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)])) : v;
    };
    const out = { ...(cut(value) as object), truncated: true };
    if (JSON.stringify(out).length <= RESULT_MAX) return out;
  }
  return { truncated: true, note: "内容太大，无法在这里返回，请到工作流页面查看" };
}

const read = (fn: (t: Awaited<ReturnType<typeof tools>>) => Promise<object>) => explained(async () => fit(await fn(await tools())), true);

// ───────────── 只读 ─────────────

const workflowId = z.string().min(1).describe("流程编号（id），可用 workflow_list 查到");
const STATUS = ["draft", "enabled", "disabled", "archived"] as const satisfies readonly WorkflowStatus[];

const list = defineReadAction({
  name: "workflow_list",
  access: "read",
  schema: z
    .object({
      q: z.string().max(100).optional().describe("按名称或说明搜索"),
      status: z.enum(STATUS).optional().describe("draft 未发布 / enabled 已启用 / disabled 已停用 / archived 已归档；不填时不含已归档"),
      page: z.number().int().min(1).optional().describe("页码，从 1 开始，每页 20 条"),
    })
    .strict(),
  available: (ctx) => can(ctx, "workflow:view"),
  run: (ctx, input) => {
    guard("workflow:view")(ctx);
    return read(async ({ redactText }) => {
      const { items, total, page, pageSize } = await (await definitions()).listWorkflows(ctx.client, ctx.user.id, input);
      return {
        items: items.map((w) => ({
          id: w.id,
          name: clip(redactText(w.name), 80),
          ...(w.description ? { description: clip(redactText(w.description), 120) } : {}),
          status: w.status,
          owner: w.owner.name,
          role: w.role,
          version: w.version,
          updatedAt: iso(w.updatedAt),
          lastRun: w.lastRun && { status: w.lastRun.status, at: iso(w.lastRun.at) },
        })),
        total,
        page,
        pageSize,
      };
    });
  },
});

const summary = defineReadAction({
  name: "workflow_get_summary",
  access: "read",
  schema: z.object({ workflowId }).strict(),
  available: (ctx) => can(ctx, "workflow:view"),
  run: async (ctx, input) => {
    guard("workflow:view")(ctx);
    // 内核保证不超过 RESULT_MAX，不能再加字段
    return explained(async () => (await tools()).summarizeWorkflow(ctx.client, ctx.user.id, input.workflowId), true);
  },
});

const getNode = defineReadAction({
  name: "workflow_get_node",
  access: "read",
  schema: z.object({ workflowId, nodeId: z.string().min(1).describe("节点编号，见 workflow_get_summary 的 nodes") }).strict(),
  available: (ctx) => can(ctx, "workflow:view"),
  run: async (ctx, input) => {
    guard("workflow:view")(ctx);
    return read((t) => t.getWorkflowNode(ctx.client, ctx.user.id, input.workflowId, input.nodeId));
  },
});

const validate = defineReadAction({
  name: "workflow_validate_draft",
  access: "read",
  schema: z.object({ workflowId }).strict(),
  available: (ctx) => can(ctx, "workflow:view"),
  run: async (ctx, input) => {
    guard("workflow:view")(ctx);
    return read((t) => t.validateWorkflowTool(ctx.client, ctx.user.id, input.workflowId));
  },
});

const listRuns = defineReadAction({
  name: "workflow_list_runs",
  access: "read",
  schema: z
    .object({
      workflowId,
      status: z.string().optional().describe(`运行状态：${Object.keys(WORKFLOW_RUN_STATUS).join(" / ")}`),
      trigger: z.string().optional().describe(`触发方式：${RUN_TRIGGER_FILTERS.map((t) => t.value).join(" / ")}`),
      from: z.string().optional().describe("创建时间不早于，ISO 8601"),
      before: z.string().optional().describe("创建时间早于，ISO 8601"),
      cursor: z.string().optional().describe("上一页返回的 nextCursor"),
      limit: limitField(20, 30),
    })
    .strict(),
  available: (ctx) => can(ctx, "workflow:view"),
  run: async (ctx, { workflowId: id, ...filter }) => {
    guard("workflow:view")(ctx);
    return read((t) => t.listWorkflowRunsTool(ctx.client, ctx.user.id, id, filter));
  },
});

const getRun = defineReadAction({
  name: "workflow_get_run",
  access: "read",
  schema: z
    .object({
      workflowId,
      runId: z.string().min(1).describe("运行编号，见 workflow_list_runs"),
      nodeRunId: z.string().min(1).optional().describe("要看输入输出的那次节点执行（nodes 里的 nodeRunId）；只有运行的发起人与运行身份本人能看"),
    })
    .strict(),
  available: (ctx) => can(ctx, "workflow:view"),
  run: async (ctx, { workflowId: id, runId, nodeRunId }) => {
    guard("workflow:view")(ctx);
    return read((t) => t.getWorkflowRunTool(ctx.client, ctx.user.id, id, runId, { nodeRunId }));
  },
});

// ───────────── 草稿 ─────────────

const createDraft = defineWriteAction({
  name: "workflow_create_draft",
  access: "write",
  schema: z
    .object({
      name: z.string().trim().min(1).max(WORKFLOW_NAME_MAX).describe("流程名称"),
      description: z.string().trim().max(WORKFLOW_DESCRIPTION_MAX).optional().describe("说明"),
    })
    .strict(),
  available: canWrite("workflow:edit"),
  guard: guard("workflow:edit"),
  async prepare(_ctx, input) {
    const { redactText } = await tools();
    return {
      risk: "L2",
      // 新建的草稿归本人，没有其他成员
      ownTarget: true,
      payload: input,
      preview: {
        title: `新建工作流「${redactText(input.name)}」`,
        summary: "只有开始与结束两个节点的空草稿，归你所有，不会自动发布或运行。",
        fields: input.description ? [{ label: "说明", value: redactText(input.description) }] : [],
      },
      context: { entityType: "workflow", entityId: null },
    };
  },
  async execute(ctx, payload: { name: string; description?: string }) {
    const { redactText } = await tools();
    const { id } = await explained(async () => (await definitions()).createWorkflow(joinTransaction(ctx.client), ctx.user.id, payload), false);
    return { result: { title: `已新建工作流「${redactText(payload.name)}」`, href: workflowHref(id), data: { id, workflowId: id } } };
  },
});

type Changes = DraftPatchResult["result"]["changes"];

const LISTED = 12;

/** 卡片与回执只写改了哪些节点的哪些字段，不写内容：卡片可能发在群里 */
function describeChanges({ added, removed, updated, addedEdges, removedEdges }: Changes) {
  const listed = (items: string[]) => names(items.slice(0, LISTED)) + (items.length > LISTED ? ` 等 ${items.length} 个` : "");
  const label = (n: { id: string; label: string }) => clip(n.label || n.id, 40);
  const lines: [string, string[]][] = [
    ["新增节点", added.map(label)],
    ["删除节点", removed.map(label)],
    ["修改节点", updated.map((n) => `${label(n)}（${n.fields.join("、")}）`)],
    ["新增连线", addedEdges.map((e) => `${e.source} → ${e.target}`)],
    ["删除连线", removedEdges.map((e) => `${e.source} → ${e.target}`)],
  ];
  const used = lines.filter(([, items]) => items.length);
  return { fields: used.map(([name, items]) => ({ label: name, value: listed(items) })), summary: used.map(([name, items]) => `${name} ${items.length}`).join("，") };
}

type PatchPayload = {
  workflowId: string;
  /** 已遮蔽的流程名称，写进回执 */
  name: string;
  baseRevision: number;
  ops: Record<string, unknown>[];
  /** 判为 L1 的依据，执行时再核对一次 */
  sole: boolean;
};

const patchDraft = defineWriteAction({
  name: "workflow_patch_draft",
  access: "write",
  schema: z
    .object({
      workflowId,
      baseRevision: z.number().int().describe("读取时得到的 draftRevision（workflow_get_summary 或 workflow_get_node）；草稿已被改过时会拒绝，须重新读取"),
      ops: z
        .array(z.record(z.string(), z.unknown()))
        .min(1)
        .max(100)
        .describe(
          "按顺序执行的修改，任何一步不成立就全部作废。每步是以下之一：" +
            '{"op":"add_node","node":{"id","type","name","config","parentId"?}}；' +
            '{"op":"update_node","id","set":{"name"?,"onBranchFailure"?,"config"?}}，config 只写要改的顶层字段，写 null 为去掉；' +
            '{"op":"remove_node","id"}，须先删除它的连线；{"op":"add_edge","source","target","sourceHandle"?}；{"op":"remove_edge","id"}。' +
            "config 的写法参照 workflow_get_node 返回的同类节点。" +
            `OA 业务节点的 type 都是 action，按 config.module 区分，新增时必须写 module：\n${actionModuleGuide("keys")}。\n` +
            "没有 module 的 action 是旧写法，仍可修改，不必补。不要写回「[已隐藏]」或「[已截断]」的内容",
        ),
    })
    .strict(),
  available: canWrite("workflow:edit"),
  guard: guard("workflow:edit"),
  async prepare(ctx, { workflowId: id, baseRevision, ops }) {
    const { previewWorkflowPatch } = await tools();
    const { name, changes } = await explained(async () => {
      const preview = await previewWorkflowPatch(ctx.client, ctx.user.id, id, { baseRevision, ops });
      const at = ops.findIndex((op) => JSON.stringify(op).includes(CUT));
      if (at >= 0) throw new ToolDenied(`第 ${at + 1} 步：内容里有「${CUT}」，说明读到的不完整，写回去会丢掉后面的内容。请不要改这个字段`);
      return preview;
    }, true);
    const sole = await isSoleOwner(ctx.client, ctx.user.id, id);
    const { fields, summary } = describeChanges(changes);
    return {
      risk: sole ? "L1" : "L2",
      payload: { workflowId: id, name, baseRevision, ops, sole },
      preview: {
        title: `修改工作流「${name}」的草稿`,
        summary: `${summary}。只改草稿，已发布的版本不受影响。`,
        fields,
        ...(sole ? {} : { warning: "这个流程有其他成员，修改后他们看到的草稿也会改变" }),
        href: workflowHref(id),
      },
      context: { entityType: "workflow", entityId: id },
    };
  },
  async execute(ctx, { workflowId: id, name, baseRevision, ops, sole }: PatchPayload) {
    if (sole && !(await isSoleOwner(ctx.client, ctx.user.id, id))) throw new ToolDenied("这个流程刚刚加入了其他成员，修改需要重新发起并由你确认", { code: "members_changed" });
    const { patchWorkflowDraft } = await tools();
    return explained(async () => {
      const { result, restore } = await patchWorkflowDraft(joinTransaction(ctx.client), ctx.user.id, id, { baseRevision, ops });
      const { summary } = describeChanges(result.changes);
      return {
        result: { title: `已修改工作流「${name}」的草稿`, href: workflowHref(id), summary, data: { id, workflowId: id, draftRevision: String(result.draftRevision) } },
        // 含完整的原草稿：只存进 undoJson，不能放进 result
        undo: { type: "workflow_draft", workflowId: id, restore },
      };
    }, false);
  },
});

/** 撤销草稿修改：之后又被改过的，saveWorkflowDraft 按修订号拒绝 */
export async function restoreWorkflowDraft(ctx: ActionContext, id: string, restore: DraftPatchResult["restore"]): Promise<void> {
  const { saveWorkflowDraft, WorkflowDefinitionError } = await definitions();
  await explained(async () => {
    try {
      await saveWorkflowDraft(joinTransaction(ctx.client), ctx.user.id, id, restore);
    } catch (e) {
      if (e instanceof WorkflowDefinitionError && e.code === "draft_conflict") throw new ToolDenied("草稿在这次修改后又被改动过，无法撤销");
      throw e;
    }
  }, false);
}

// ───────────── 送审与运行 ─────────────

const submitVersion = defineWriteAction({
  name: "workflow_submit_version",
  access: "write",
  schema: z.object({ workflowId, note: z.string().trim().max(PUBLISH_NOTE_MAX).optional().describe("修改说明，写进审批单或版本记录") }).strict(),
  available: canWrite("workflow:publish"),
  guard: guard("workflow:publish"),
  async prepare(ctx, { workflowId: id, note }) {
    const [{ previewWorkflowPublish }, { getWorkflow }, { redactText }] = await Promise.all([import("@/lib/workflow/server/publish"), definitions(), tools()]);
    const { TIER_BASIS, tierReasonLine } = await import("@/lib/workflow/publish-tier");
    return explained(async () => {
      const { draftRevision: baseRevision } = await getWorkflow(ctx.client, ctx.user.id, id);
      const p = await previewWorkflowPublish(ctx.client, ctx.user.id, id, { baseRevision });
      const effects = p.sideEffects.map((i) => `${clip(redactText(i.nodeName), 40)}（${[sideEffectKind(i), ...i.risks].join(" ")}）`);
      const { mode, reasons } = p.tier;
      const review = mode === "review";
      const why = reasons.map((r) => clip(redactText(tierReasonLine(r)), 80));
      return {
        risk: "L3" as const,
        // 拍板的是此刻的草稿与判级，之后又变过就不提交
        payload: { workflowId: id, baseRevision, note, expectedMode: mode },
        preview: {
          title: review ? `提交工作流「${redactText(p.workflowName)}」v${p.nextVersion} 发布审批` : `直接发布工作流「${redactText(p.workflowName)}」v${p.nextVersion}`,
          summary: review ? "确认后提交发布审批，审批通过才会生效。" : "确认后新版本立即生效，不经过审批。",
          fields: [
            { label: "版本", value: `${p.currentVersion === null ? "首次发布" : `v${p.currentVersion}`} → v${p.nextVersion}` },
            { label: "运行身份", value: `${p.runAs.name}（定时与事件触发时使用其权限）` },
            review ? { label: "需要审批的原因", value: why.slice(0, LISTED).join("；") + (why.length > LISTED ? ` 等 ${why.length} 项` : "") } : { label: "免审依据", value: TIER_BASIS[mode] },
            { label: "有副作用的步骤", value: effects.length ? names(effects.slice(0, LISTED)) + (effects.length > LISTED ? ` 等 ${effects.length} 个` : "") : "没有" },
            ...(note ? [{ label: "修改说明", value: redactText(note) }] : []),
          ],
          warning: "发布后流程会以你的身份自动运行，请先在画布上核对草稿",
          confirmLabel: review ? "提交审批" : "直接发布",
          href: workflowHref(id),
        },
        context: { entityType: "workflow", entityId: id },
      };
    }, true);
  },
  async execute(ctx, payload: { workflowId: string; baseRevision: number; note?: string; expectedMode?: PublishMode }) {
    const { submitWorkflowVersion } = await import("@/lib/workflow/server/publish");
    // 升级前生成的卡片没有判级，上面写的是提交审批
    const { workflowId: id, baseRevision, note, expectedMode = "review" } = payload;
    const v = await explained(() => submitWorkflowVersion(joinTransaction(ctx.client), ctx.user.id, id, { baseRevision, note, expectedMode }), false);
    const told = v.approvalId ? { title: `已提交 v${v.version} 的发布审批`, summary: "审批通过后生效" } : { title: `已发布 v${v.version}`, summary: "新版本已经生效" };
    return { result: { ...told, href: workflowHref(id), data: { id: v.id, workflowId: id, version: String(v.version), approvalId: v.approvalId } } };
  },
});

/** 当前可以手动运行的版本与要填的内容；不能运行时说明原因 */
async function runnable(ctx: ActionContext, id: string) {
  const [{ getWorkflow, WorkflowDefinitionError }, { assertWorkflowAccess }] = await Promise.all([definitions(), import("@/lib/workflow/server/access")]);
  await assertWorkflowAccess(ctx.client, ctx.user.id, id, "run");
  const w = await getWorkflow(ctx.client, ctx.user.id, id);
  if (w.status === "archived") throw new WorkflowDefinitionError("archived", "流程已归档，恢复后才能运行");
  if (w.publishedVersion === null) throw new WorkflowDefinitionError("not_published", "流程还没有发布，不能运行");
  if (w.status === "disabled") throw new WorkflowDefinitionError("invalid_input", "流程已停用，启用后才能运行");
  if (!w.runFields) throw new WorkflowDefinitionError("invalid_definition", "版本不可用，不能运行");
  return { name: w.name, version: w.publishedVersion, fields: w.runFields };
}

const startRun = defineWriteAction({
  name: "workflow_start_run",
  access: "write",
  schema: z
    .object({
      workflowId,
      input: z.record(z.string(), z.unknown()).optional().describe("运行输入，键为开始节点的字段 key（workflow_get_node 读开始节点可见）"),
    })
    .strict(),
  available: canWrite("workflow:run"),
  guard: guard("workflow:run"),
  async prepare(ctx, { workflowId: id, input = {} }) {
    const [{ readRunInput }, { WorkflowDefinitionError }, { redact, redactText }] = await Promise.all([import("@/lib/workflow/server/nodes"), definitions(), tools()]);
    return explained(async () => {
      const { name, version, fields } = await runnable(ctx, id);
      const { value, problems } = readRunInput(fields, input);
      if (problems.length) throw new WorkflowDefinitionError("invalid_input", `运行输入不正确：${problems.join("；")}`);
      const shown = redact(value);
      return {
        risk: "L3" as const,
        payload: { workflowId: id, version, input: value },
        preview: {
          title: `运行工作流「${redactText(name)}」v${version}`,
          summary: "以你的身份正式运行已发布的版本。",
          fields: fields.map((x) => ({ label: x.label || x.key, value: clip(typeof shown[x.key] === "string" ? (shown[x.key] as string) : JSON.stringify(shown[x.key]), 200) })),
          warning: "正式运行会真实写入数据、调用外部接口，执行后不能撤销",
          confirmLabel: "开始运行",
          href: workflowHref(id),
        },
        context: { entityType: "workflow", entityId: id },
      };
    }, true);
  },
  async execute(ctx, payload: { workflowId: string; version: number; input: Record<string, unknown> }) {
    const [{ startPublishedRun }, { redactText }] = await Promise.all([import("@/lib/workflow/server/runs"), tools()]);
    const { workflowId: id, version, input } = payload;
    return explained(async () => {
      const now = await runnable(ctx, id);
      if (now.version !== version) throw new ToolDenied(`流程已经换成 v${now.version}，确认的是 v${version}，请重新发起`);
      const run = await startPublishedRun(joinTransaction(ctx.client), ctx.user.id, id, input);
      return { result: { title: `已开始运行「${redactText(now.name)}」v${version}`, href: workflowHref(id, run.id), data: { id: run.id, runId: run.id, workflowId: id } } };
    }, false);
  },
});

export const workflowActions: ActionDef[] = [list, summary, getNode, validate, listRuns, getRun, createDraft, patchDraft, submitVersion, startRun];
