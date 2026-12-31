/**
 * 工作流工具内核：网关、REST 接口与 Hermes 的 MCP 共用，三个入口不各写一套（不依赖 next/*）。
 *
 * - 每个函数都按 userId 此刻的权限检查；看不到的流程与不存在的抛同一个错误。
 * - 失败一律抛错：WorkflowAccessError（403 / 404），或 WorkflowDefinitionError（code 与逐条 issues；补丁另有出错的步骤 op）。
 * - 返回值都能直接 JSON.stringify，凭据已遮住。唯一的例外是 patchWorkflowDraft 的 restore，只能留在服务端。
 */
import "server-only";

export { WorkflowAccessError } from "../access";
export { WorkflowDefinitionError } from "../definitions";
export { getWorkflowNode, type WorkflowNodeView } from "./nodes";
export { WorkflowPatchError, patchWorkflowDraft, previewWorkflowPatch, type DraftPatchResult } from "./patch-draft";
export { HIDDEN, redact, redactText } from "./redact";
export { RUNS_PAGE_MAX, getWorkflowRunTool, listWorkflowRunsTool, type RunToolDetail, type RunToolItem, type RunToolNode, type RunsToolFilter } from "./runs";
export { SUMMARY_MAX_CHARS, summarizeWorkflow, type WorkflowSummary } from "./summary";
export { validateWorkflowTool, type WorkflowValidation } from "./validate";
