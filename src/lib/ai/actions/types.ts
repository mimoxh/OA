/**
 * Unified Action Gateway 的服务端类型：动作定义、执行计划、回执与撤销信息。
 * 动作始终以「当前提问的真人用户」身份执行（见 ../tools/context），不依赖 next/*。
 */
import type { z } from "zod";
import type { CardField } from "@/lib/im/types";
import type { DraftPatchResult } from "@/lib/workflow/server/tools";
import type { AiToolContext } from "../tools/context";
import type { AiActionName, AiRiskLevel } from "./catalog";

export type ActionContext = AiToolContext;

export type WriteRisk = Exclude<AiRiskLevel, "L0">;

/** direct：L1 直接执行 + 回执卡；confirm：L2 Diff 待确认；strong：L3 强确认 */
export type ActionMode = "direct" | "confirm" | "strong";

export const RISK_MODE: Record<WriteRisk, ActionMode> = { L1: "direct", L2: "confirm", L3: "strong" };

export type DiffRow = { label: string; before: string | null; after: string | null };

/** 卡片展示内容（存入 AiActionDraft.diffJson） */
export type ActionPreview = {
  title: string;
  summary?: string | null;
  fields?: CardField[];
  /** 字段级对比：字段：旧值 → 新值 */
  diff?: DiffRow[];
  /** 文档修订片段对比 */
  textDiff?: { label?: string | null; before: string; after: string } | null;
  /** L3 / 取消等醒目提示 */
  warning?: string | null;
  /** 审批决定类动作：AI 建议的决定；驳回必须填写理由 */
  decision?: { suggested: "approve" | "reject" } | null;
  confirmLabel?: string | null;
  /** 执行前即可打开的目标链接（已有单据） */
  href?: string | null;
  /** 卡片上的来源 / 治理提示：定时巡检生成的建议、个人信任策略触发限流后转为待确认等 */
  notice?: string | null;
};

export type ActionPlan<P = unknown> = {
  risk: WriteRisk;
  /** 只影响本人独占的对象。个人信任策略（免确认）只在它为真时生效，没写按涉及他人处理，仍要本人确认 */
  ownTarget?: boolean;
  /** 可 JSON 序列化的规范化参数：确认时按它执行 */
  payload: P;
  preview: ActionPreview;
  /** 目标对象，写入 contextEntityType / contextEntityId */
  context?: { entityType: string; entityId: string | null } | null;
};

/** prepare 的只读分支（如 inbox_triage_notifications 的查询）：直接把数据返回给模型，不生成卡片 */
export type ActionReadShortcut = { read: unknown };

export type ActionResult = {
  title: string;
  href: string | null;
  summary?: string | null;
  /** 执行后的明细（如挂上的附件与链接）：返回给模型，并在卡片上取代预览里的 fields；撤销后恢复为预览 */
  fields?: CardField[];
  /** 新建 / 修改对象的标识（见 catalog 的 AI_ACTION_OUTPUTS）：复合计划的后续步骤以 {{$step.N.字段}} 引用 */
  data?: Record<string, string | null>;
};

export type TaskSnapshot = Partial<{
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assigneeId: string | null;
  startDate: string | null;
  dueDate: string | null;
  milestoneId: string | null;
}>;

/** L1 撤销信息（存入 AiActionDraft.undoJson） */
export type UndoSpec =
  | { type: "doc_version"; documentId: string; versionId: string }
  | { type: "doc_trash"; documentId: string; restored?: boolean }
  | { type: "task_delete"; taskIds: string[]; projectId: string | null }
  | { type: "task_snapshot"; taskId: string; before: TaskSnapshot; after: TaskSnapshot }
  | { type: "event_rsvp"; eventId: string; before: string; after: string }
  | { type: "notification_read"; ids: string[] }
  | { type: "comment_delete"; commentId: string }
  | { type: "task_attachments_remove"; taskId: string; attachmentIds: string[] }
  /** 文档移入回收站的撤销：仍是同一批删除时从回收站恢复 */
  | { type: "doc_untrash"; documentId: string; deletedAt: string }
  /** 移动文档的撤销：仍在移动后的位置时放回原父页面（原来紧随其后的同级页面之前） */
  | { type: "doc_move"; documentId: string; from: { spaceId: string; parentId: string | null; nextSiblingId: string | null }; to: { spaceId: string; parentId: string | null } }
  | { type: "doc_comment_delete"; commentId: string }
  /** 多维表格新增记录的撤销：把新增的行移入回收站 */
  | { type: "db_rows_trash"; databaseId: string; rowIds: string[] }
  /** 多维表格修改记录的撤销：字段仍是修改后的值时恢复修改前的值（null 为空） */
  | {
      type: "db_row_values";
      databaseId: string;
      rowId: string;
      before: { title?: string; properties: Record<string, unknown> };
      after: { title?: string; properties: Record<string, unknown> };
    }
  | { type: "conversation_pref"; conversationId: string; before: { pinned?: boolean; muted?: boolean }; after: { pinned?: boolean; muted?: boolean } }
  | { type: "timelog_delete"; timeLogId: string }
  /** 流程草稿的撤销：restore 含完整的原草稿（提示词，可能还有写死的凭据），只能留在服务端 */
  | { type: "workflow_draft"; workflowId: string; restore: DraftPatchResult["restore"] }
  | {
      type: "opportunity_stage";
      opportunityId: string;
      before: { stage: string; probability: number; lostReason: string | null };
      after: { stage: string };
      /** 赢单时客户状态被改为「成交客户」：撤销时恢复原状态 */
      customer?: { id: string; before: string; after: string } | null;
    };

/** 确认时卡片上的附加输入（L3 审批决定可以改选同意 / 驳回并填写意见）；draftId 供生成预填链接等使用 */
export type ExecuteOptions = { draftId: string; reason?: string | null; decision?: "approve" | "reject" | null };

/** 卡片确认的输入：L3 必须带 strong = true（卡片上的二次确认），服务端硬校验 */
export type ConfirmOptions = { reason?: string | null; decision?: "approve" | "reject" | null; strong?: boolean };

export type ExecuteOutput = { result: ActionResult; undo?: UndoSpec | null };

export type ReadActionDef<S extends z.ZodType = z.ZodType> = {
  name: AiActionName;
  access: "read";
  schema: S;
  /** 不满足时不向模型提供该动作（调用时仍会在 run 内再次校验） */
  available: (ctx: ActionContext) => boolean;
  run: (ctx: ActionContext, input: z.output<S>) => Promise<unknown>;
};

export type WriteActionDef<S extends z.ZodType = z.ZodType, P = unknown> = {
  name: AiActionName;
  access: "write";
  schema: S;
  available: (ctx: ActionContext) => boolean;
  /** 实时校验模块启用与权限点：prepare 前与确认执行前（以确认人当前身份）各校验一次，不满足时抛出 ToolDenied */
  guard: (ctx: ActionContext) => void;
  /** tx（默认）：网关在同一事务内占位 + 执行 + 审计；external：执行中有跨进程调用（协同服务），不能包在数据库事务里 */
  mode?: "tx" | "external";
  /** 内置助手等特殊路径完全接管（返回非 null 时直接作为工具结果），例如 im_send_message 沿用白名单直发 */
  override?: (ctx: ActionContext, input: z.output<S>) => Promise<unknown | null>;
  /** 复合计划先把参数存库，用户批准后才执行：在存库前把不该进数据库的内容（如文件）换成引用，返回要保存的参数 */
  stash?: (ctx: ActionContext, input: z.output<S>) => Promise<Record<string, unknown>>;
  /** 以提问人身份校验实时权限 / 数据范围 / 模块启用、解析参数并动态判级；不落库 */
  prepare: (ctx: ActionContext, input: z.output<S>) => Promise<ActionPlan<P> | ActionReadShortcut>;
  /** 确认（或 L1 直接执行）时再次实时校验权限与数据范围后执行；mode = tx 时 ctx.client 是事务 */
  execute: (ctx: ActionContext, payload: P, opts: ExecuteOptions) => Promise<ExecuteOutput>;
};

export type ActionDef = ReadActionDef | WriteActionDef;

export function defineReadAction<S extends z.ZodType>(def: ReadActionDef<S>): ActionDef {
  return def as unknown as ActionDef;
}

export function defineWriteAction<S extends z.ZodType, P>(def: WriteActionDef<S, P>): ActionDef {
  return def as unknown as ActionDef;
}

export function isReadShortcut(v: ActionPlan | ActionReadShortcut): v is ActionReadShortcut {
  return "read" in v;
}
