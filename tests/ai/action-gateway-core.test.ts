import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  AI_ACTION_DEFS,
  AI_ACTION_DOMAINS,
  AI_ACTION_NAMES,
  AI_ACTION_UNDO_WINDOW_MS,
  actionForLegacyTool,
  actionsOfDomain,
  upgradeEnabledTools,
} from "@/lib/ai/actions/catalog";
import { actionDef, actionParameters, allActionDefs, normalizeArgs, parseActionInput } from "@/lib/ai/actions/registry";
import { buildActionCard, undoDeadline } from "@/lib/ai/actions/card";
import { mcpToolDefs, resolveToolCall } from "@/lib/ai/tools";
import { ToolDenied } from "@/lib/ai/tools/context";
import { toGeminiSchema } from "@/lib/ai/client";
import { createAgentSchema } from "@/lib/ai/admin";
import {
  AI_BUILTIN_ONLY_TOOLS,
  AI_CAPABILITY_NAMES,
  AI_DEFAULT_AGENT_TOOLS,
  AI_TOOL_DEFS,
  AI_TOOL_NAMES,
  aiToolLabel,
  isAiWriteTool,
  MCP_SESSION_ARG,
  oaToolFromMcpName,
} from "@/lib/ai/shared";

const LEGACY_ALIASES: Record<string, string> = {
  search_accessible_docs: "docs_search",
  read_accessible_doc: "docs_read",
  query_accessible_approvals: "oa_get_approval_detail",
  query_accessible_crm: "crm_get_customer_360",
  query_accessible_projects: "pms_get_project_detail",
  draft_cloud_doc: "docs_create_page",
  draft_todo_task: "pms_create_task",
  draft_approval: "oa_submit_approval",
  draft_calendar_event: "calendar_create_event",
  draft_crm_followup: "crm_create_followup",
  send_im_message: "im_send_message",
};

describe("Unified Action Gateway：目录与注册表", () => {
  it("目录与实现一一对应：≥ 27 个动作覆盖 8 大业务域，名称唯一", () => {
    assert.ok(AI_ACTION_NAMES.length >= 27, `动作数 ${AI_ACTION_NAMES.length}`);
    assert.equal(new Set(AI_ACTION_NAMES).size, AI_ACTION_NAMES.length);
    assert.equal(allActionDefs().length, AI_ACTION_NAMES.length);
    for (const n of AI_ACTION_NAMES) {
      const def = actionDef(n)!;
      assert.ok(def, `${n} 有实现`);
      assert.equal(def.access, AI_ACTION_DEFS.find((d) => d.name === n)!.access, `${n} 读写类型与目录一致`);
      assert.ok(!AI_TOOL_NAMES.includes(n as never), `${n} 不与旧工具重名`);
    }
    // Phase 2 起多了「多步复合计划」元动作域（只有 propose_action_plan 一个动作）
    assert.deepEqual(AI_ACTION_DOMAINS.map((d) => d.key), ["im", "docs", "calendar", "oa", "pms", "crm", "org", "workflow", "plan"]);
    for (const d of AI_ACTION_DOMAINS) if (d.key !== "plan") assert.ok(actionsOfDomain(d.key).length >= 2, `${d.label} 至少 2 个动作`);
    assert.ok(AI_ACTION_DEFS.filter((d) => d.access === "write").length >= 15, "写动作 ≥ 15");
  });

  it("参数 Schema 由 Zod 单源导出：顶层 object、无 $schema，可转换为 Gemini Schema", () => {
    for (const n of AI_ACTION_NAMES) {
      const s = actionParameters(n);
      assert.equal(s.type, "object", n);
      assert.ok(s.properties && typeof s.properties === "object", n);
      assert.equal(s.$schema, undefined, n);
      assert.equal(s.additionalProperties, false, `${n} 拒绝多余字段`);
      const g = toGeminiSchema(s);
      assert.ok(g.type === "OBJECT" || g.type === "STRING", n);
    }
    const p = actionParameters("docs_patch_content");
    assert.deepEqual((p.properties!.mode as { enum: string[] }).enum, ["append", "prepend", "replace_section", "replace_all"]);
    assert.deepEqual([...(p.required ?? [])].sort(), ["content", "documentId", "mode"]);
  });

  it("legacyAliases：旧工具名映射到取代它的新动作；编辑 Agent 时升级并去掉内置专属工具", () => {
    for (const [legacy, next] of Object.entries(LEGACY_ALIASES)) assert.equal(actionForLegacyTool(legacy), next, legacy);
    assert.equal(actionForLegacyTool("get_my_workbench_summary"), null, "工作台摘要保留为旧工具");
    assert.deepEqual(upgradeEnabledTools(["search_accessible_docs", "docs_search", "draft_todo_task", "send_im_message", "get_my_workbench_summary"], AI_BUILTIN_ONLY_TOOLS), [
      "docs_search",
      "pms_create_task",
      "get_my_workbench_summary",
    ]);
  });

  it("调用路由：旧工具照旧执行；新动作按名称或其旧别名启用；沿用旧名调用映射到已启用的新动作", () => {
    assert.deepEqual(resolveToolCall("search_accessible_docs", ["search_accessible_docs"]), { kind: "tool", name: "search_accessible_docs" });
    assert.deepEqual(resolveToolCall("docs_search", ["docs_search"]), { kind: "action", name: "docs_search" });
    assert.deepEqual(resolveToolCall("docs_search", ["search_accessible_docs"]), { kind: "action", name: "docs_search" }, "存量 Agent 启用了旧工具也能调用新动作");
    assert.deepEqual(resolveToolCall("draft_todo_task", ["pms_create_task"]), { kind: "action", name: "pms_create_task" });
    assert.equal(resolveToolCall("docs_patch_content", ["docs_search"]), null);
    assert.equal(resolveToolCall("delete_everything", AI_CAPABILITY_NAMES), null);
  });

  it("MCP tools/list：新动作附带必填 oa_session，旧工具定义不变；同时启用时不重复提供被取代的旧工具", () => {
    const legacyOnly = mcpToolDefs(AI_TOOL_NAMES, MCP_SESSION_ARG);
    assert.deepEqual(legacyOnly.map((t) => t.name), AI_TOOL_NAMES);
    const both = mcpToolDefs(["draft_cloud_doc", "docs_create_page", "get_my_workbench_summary", "oa_decide_approval"], MCP_SESSION_ARG);
    assert.deepEqual(both.map((t) => t.name), ["get_my_workbench_summary", "docs_create_page", "oa_decide_approval"]);
    const decide = both.find((t) => t.name === "oa_decide_approval")!;
    assert.ok((decide.inputSchema.required as string[]).includes(MCP_SESSION_ARG));
    assert.ok((decide.inputSchema.required as string[]).includes("instanceId"));
    assert.match(decide.description, /强确认/);
    assert.equal(decide.title, "处理待我审批");
  });

  it("参数规整：数字 / 布尔字符串、JSON 字符串对象、逗号分隔数组、null 与多余字段", () => {
    assert.deepEqual(normalizeArgs("pms_list_tasks", { limit: "5", overdue: "true", project: null, bogus: 1 }), { limit: 5, overdue: true });
    assert.deepEqual(normalizeArgs("oa_submit_approval", { flow: "请假", formData: '{"days":"2"}' }), { flow: "请假", formData: { days: "2" } });
    assert.deepEqual(normalizeArgs("calendar_check_availability", { users: "张三，李四、王五", from: "2026-01-01", to: "2026-01-02" }).users, ["张三", "李四", "王五"]);
    assert.deepEqual(normalizeArgs("docs_read", { documentId: 123 }), { documentId: "123" });
  });

  it("参数校验失败作为预期错误返回给模型", () => {
    assert.throws(() => parseActionInput(actionDef("docs_patch_content")!, { documentId: "d", mode: "rewrite", content: "x" }), (e: unknown) => e instanceof ToolDenied && /参数不合法/.test((e as Error).message));
    assert.throws(() => parseActionInput(actionDef("calendar_respond_event")!, { eventId: "e" }), ToolDenied);
    assert.deepEqual(parseActionInput(actionDef("calendar_respond_event")!, { eventId: "e", status: "declined", extra: true }), { eventId: "e", status: "declined" });
  });

  it("Agent 能力：默认只开只读能力；保存时接受旧工具与新动作，拒绝未知名称", () => {
    for (const n of AI_DEFAULT_AGENT_TOOLS) assert.ok(!isAiWriteTool(n), `${n} 是只读`);
    assert.ok(AI_DEFAULT_AGENT_TOOLS.includes("docs_search") && AI_DEFAULT_AGENT_TOOLS.includes("get_my_workbench_summary"));
    const base = { name: "a", avatarColor: "#337ea9", providerId: "p", visibility: "PRIVATE" };
    assert.equal(createAgentSchema.safeParse({ ...base, enabledTools: AI_CAPABILITY_NAMES }).success, true);
    assert.equal(createAgentSchema.safeParse({ ...base, enabledTools: ["drop_database"] }).success, false);
    assert.ok(isAiWriteTool("docs_patch_content") && !isAiWriteTool("docs_read") && isAiWriteTool("draft_cloud_doc"));
  });

  it("Hermes 进度行识别 OA 新动作（最长名称优先）并显示中文名", () => {
    assert.equal(oaToolFromMcpName("mcp_oa_docs_read"), "docs_read");
    assert.equal(oaToolFromMcpName("mcp_oa_im_read_messages"), "im_read_messages");
    assert.equal(oaToolFromMcpName("mcp_oa_search_accessible_docs"), "search_accessible_docs");
    assert.equal(oaToolFromMcpName("web_search"), null);
    assert.equal(aiToolLabel("oa_decide_approval"), "处理待我审批");
    assert.equal(aiToolLabel(AI_TOOL_DEFS[0].name), AI_TOOL_DEFS[0].label);
  });
});

describe("动作卡片：回执 / Diff / 强确认", () => {
  const base = {
    id: "d1",
    kind: "pms_update_task",
    actionName: "pms_update_task",
    userId: "u1",
    payload: "{}",
    error: null,
    undoneAt: null,
    diffJson: JSON.stringify({ title: "写周报", diff: [{ label: "状态", before: "待办", after: "已完成" }], href: "/pms/projects/p?task=t" }),
    result: JSON.stringify({ title: "写周报", href: "/pms/projects/p?task=t", summary: null }),
  };

  it("L1 执行回执：已执行、可撤销截止时间 = 执行时间 + 10 分钟；撤销后不可再撤销", () => {
    const at = new Date("2026-12-05T10:00:00Z");
    const d = { ...base, status: "CONFIRMED", riskLevel: "L1", executionMode: "direct", undoJson: '{"type":"task_snapshot"}', decidedAt: at };
    const card = buildActionCard(d, "张三");
    assert.equal(card.template, "ai_draft");
    assert.deepEqual(card.status, { label: "已执行", color: "green" });
    assert.equal(card.draft!.action!.risk, "L1");
    assert.equal(card.draft!.action!.undoUntil, new Date(at.getTime() + AI_ACTION_UNDO_WINDOW_MS).toISOString());
    assert.equal(card.draft!.action!.diff![0].after, "已完成");
    assert.equal(card.link, "/pms/projects/p?task=t");
    assert.equal(undoDeadline({ ...d, undoneAt: new Date() }), null);
    const undone = buildActionCard({ ...d, status: "UNDONE", undoneAt: new Date() }, "张三");
    assert.deepEqual(undone.status, { label: "已撤销", color: "gray" });
    assert.equal(undone.draft!.action!.undoUntil, null);
  });

  it("L2 待确认 / L3 待强确认 / 失败 / 已取消的状态与颜色；L2 没有撤销", () => {
    const pending = (riskLevel: string, executionMode: string, status = "PENDING") =>
      buildActionCard({ ...base, status, riskLevel, executionMode, undoJson: null, decidedAt: null, result: null }, "张三");
    assert.deepEqual(pending("L2", "confirm").status, { label: "待确认", color: "blue" });
    assert.deepEqual(pending("L3", "strong").status, { label: "待强确认", color: "red" });
    assert.equal(pending("L3", "strong").draft!.action!.mode, "strong");
    assert.deepEqual(pending("L2", "confirm", "FAILED").status, { label: "失败", color: "red" });
    assert.deepEqual(pending("L2", "confirm", "CANCELLED").status, { label: "已取消", color: "gray" });
    assert.equal(undoDeadline({ status: "CONFIRMED", executionMode: "confirm", undoJson: "{}", decidedAt: new Date(), undoneAt: null }), null);
  });

  it("每个写动作都声明了确认前的实时权限校验（guard）", () => {
    for (const d of allActionDefs()) if (d.access === "write") assert.equal(typeof d.guard, "function", d.name);
    assert.ok(z.toJSONSchema(actionDef("inbox_triage_notifications")!.schema));
  });
});
