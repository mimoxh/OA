/** 画布「AI 生成」的请求与结果，页面与服务端共用 */
import type { PatchOp } from "./core/patch";
import type { WorkflowDefinition } from "./core/types";

export const GENERATE_PROMPT_MAX = 4000;

/** where 为节点名称或「连线 a → b」，整个流程的问题为空串 */
export type GenerateIssue = { where: string; field: string | null; message: string };

/** 修改现有流程的结果。ops 应用到请求时的画布内容上已通过校验；ok 为 false 时只有问题明细 */
export type EditResult = { ok: true; ops: PatchOp[]; model: string } | { ok: false; issues: GenerateIssue[]; model: string };

/** ok 为 false 时模型的定义不合法，只给出问题明细，不带定义 */
export type GenerateResult = { ok: true; definition: WorkflowDefinition; model: string } | { ok: false; issues: GenerateIssue[]; model: string };
