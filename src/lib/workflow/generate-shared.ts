/** 画布「AI 生成」的请求与结果，页面与服务端共用 */
import type { WorkflowDefinition } from "./core/types";

export const GENERATE_PROMPT_MAX = 4000;

/** where 为节点名称或「连线 a → b」，整个流程的问题为空串 */
export type GenerateIssue = { where: string; field: string | null; message: string };

/** ok 为 false 时模型的定义不合法，只给出问题明细，不带定义 */
export type GenerateResult = { ok: true; definition: WorkflowDefinition; model: string } | { ok: false; issues: GenerateIssue[]; model: string };
