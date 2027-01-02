// #66 Phase 4：动作目录全覆盖（56 个动作）、风险分级与信任分组、Hermes MCP tools/list 全量导出、标准工具集一键同步、
// 高频协作场景模板按权限展示，以及多维表格「人类可读值 ↔ 存储值」转换的纯函数
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AI_ACTION_DEFS, AI_ACTION_NAMES, AI_ACTION_OUTPUTS, AI_PLAN_STEP_ACTIONS, aiActionMeta } from "@/lib/ai/actions/catalog";
import { actionDescription, actionParameters, allActionDefs } from "@/lib/ai/actions/registry";
import { isTrustableAction, isTrustLockedAction, trustCatalog } from "@/lib/ai/actions/trust-shared";
import { domainOfAction, moduleOfDomain } from "@/lib/ai/studio/center-shared";
import { isExternalUndo } from "@/lib/ai/actions/undo";
import { planArgLabel, planArgValue } from "@/lib/ai/actions/plan-shared";
import { mcpToolDefs } from "@/lib/ai/tools";
import { createAgentSchema } from "@/lib/ai/admin";
import { AI_DEFAULT_AGENT_TOOLS, AI_STANDARD_AGENT_TOOLS, MCP_SESSION_ARG, missingStandardTools } from "@/lib/ai/shared";
import { availablePlaybooks, playbookByKey, STUDIO_PLAYBOOKS } from "@/lib/ai/studio/playbooks";
import { CellInputError, coerceCellInput, coerceFilter, coerceRowInput, findProperty, isWritableProperty, storedCellText } from "@/lib/docs/database/typed-input";
import type { PropertyDefinition } from "@/lib/docs/database/types";

const NEW_ACTIONS = [
  "docs_get_database_schema",
  "docs_query_database_rows",
  "docs_insert_database_rows",
  "docs_update_database_row",
  "docs_delete_database_row",
  "docs_move_document",
  "docs_trash_document",
  "docs_restore_document",
  "docs_add_comment",
  "im_create_group",
  "im_add_group_members",
  "im_update_group",
  "im_update_conversation_pref",
  "oa_list_announcements",
  "oa_publish_announcement",
  "pms_create_project",
  "pms_create_milestone",
  "pms_update_milestone",
  "pms_log_work_hours",
  "crm_create_contact",
  "crm_update_contact",
  "crm_convert_opportunity_to_order",
  "crm_record_payment",
];

const PROPS: PropertyDefinition[] = [
  { id: "t", name: "名称", type: "title" },
  { id: "s", name: "状态", type: "select", options: [{ id: "o1", name: "Open", color: "gray" }, { id: "o2", name: "进行中", color: "blue" }] },
  { id: "m", name: "标签", type: "multi_select", options: [{ id: "a", name: "前端", color: "blue" }, { id: "b", name: "后端", color: "green" }] },
  { id: "p", name: "负责人", type: "person" },
  { id: "d", name: "日期", type: "date" },
  { id: "n", name: "金额", type: "number" },
  { id: "c", name: "完成", type: "checkbox" },
  { id: "u", name: "链接", type: "url" },
  { id: "x", name: "备注", type: "text" },
  { id: "r", name: "关联", type: "relation" },
  { id: "z", name: "旧字段", type: "text", deletedAt: "2026-01-01" },
];
const ctx = { members: [{ id: "u1", name: "张三", avatarColor: "#000", title: null }, { id: "u2", name: "张三丰", avatarColor: "#000", title: null }, { id: "u3", name: "李四", avatarColor: "#000", title: null }], meId: "u3" };
const def = (id: string) => PROPS.find((p) => p.id === id)!;

describe("Phase 4 动作目录与风险分级", () => {
  it("目录扩充到 56 个动作：23 个新增动作全部注册实现，名称唯一", () => {
    assert.ok(AI_ACTION_NAMES.length >= 56, `动作数 ${AI_ACTION_NAMES.length}`);
    assert.equal(new Set(AI_ACTION_NAMES).size, AI_ACTION_NAMES.length);
    assert.equal(allActionDefs().length, AI_ACTION_NAMES.length);
    for (const n of NEW_ACTIONS) assert.ok((AI_ACTION_NAMES as string[]).includes(n), n);
  });

  it("风险分级贴合需求：转单 / 回款 / 发布公告为永久 L3；撤回审批 L2；按归属动态判级的动作覆盖 L1 / L2", () => {
    for (const n of ["crm_convert_opportunity_to_order", "crm_record_payment", "oa_publish_announcement"]) assert.equal(aiActionMeta(n)!.risk, "L3", n);
    for (const n of ["oa_withdraw_approval", "docs_delete_database_row", "im_create_group", "im_add_group_members", "im_update_group", "pms_create_project", "pms_create_milestone", "pms_update_milestone", "crm_create_contact", "crm_update_contact"]) assert.equal(aiActionMeta(n)!.risk, "L2", n);
    assert.equal(aiActionMeta("im_update_conversation_pref")!.risk, "L1");
    for (const n of ["docs_insert_database_rows", "docs_update_database_row", "docs_move_document", "docs_trash_document", "docs_restore_document", "docs_add_comment", "pms_log_work_hours"]) {
      assert.equal(aiActionMeta(n)!.risk, "dynamic", n);
      assert.deepEqual(aiActionMeta(n)!.riskRange, ["L1", "L2"], n);
    }
    for (const n of ["docs_get_database_schema", "docs_query_database_rows", "oa_list_announcements"]) assert.equal(aiActionMeta(n)!.access, "read", n);
    assert.match(actionDescription("crm_record_payment"), /强确认/);
  });

  it("信任分组：L3 永久锁定不可免确认；只影响本人时有用的才有开关", () => {
    for (const n of ["crm_convert_opportunity_to_order", "crm_record_payment", "oa_publish_announcement"]) assert.deepEqual([isTrustLockedAction(n), isTrustableAction(n)], [true, false], n);
    for (const n of ["docs_delete_database_row", "pms_create_milestone", "crm_update_contact"]) assert.equal(isTrustableAction(n), true, n);
    for (const n of ["docs_insert_database_rows", "docs_move_document", "pms_log_work_hours", "im_create_group", "oa_withdraw_approval", "im_update_conversation_pref"]) assert.equal(isTrustableAction(n), false, n);
  });

  it("新增写动作都声明了复合计划可引用的产出，且都能作为计划步骤；参数都有中文标签", () => {
    for (const n of NEW_ACTIONS.filter((x) => aiActionMeta(x)!.access === "write")) {
      assert.ok(AI_ACTION_OUTPUTS[n as keyof typeof AI_ACTION_OUTPUTS]?.includes("title"), n);
      assert.ok((AI_PLAN_STEP_ACTIONS as string[]).includes(n), n);
      for (const k of Object.keys(actionParameters(n as never).properties ?? {})) assert.match(planArgLabel(k, n) ?? "", /[一-龥]/, `${n}.${k}`);
    }
    assert.deepEqual(AI_ACTION_OUTPUTS.pms_create_project, ["id", "projectId", "code", "title", "href"]);
    assert.equal(planArgLabel("title", "crm_create_contact"), "职位");
    assert.equal(planArgValue("status", "DONE", "pms_update_milestone"), "已达成");
    assert.equal(planArgValue("status", "ACTIVE", "pms_create_project"), "进行中");
    assert.equal(planArgValue("visibility", "PUBLIC", "pms_create_project"), "公开");
  });

  it("文档回收站 / 恢复的撤销经协同服务（不放在数据库事务里），移动与记录撤销在事务内", () => {
    assert.equal(isExternalUndo({ type: "doc_untrash", documentId: "d", deletedAt: "" }), true);
    assert.equal(isExternalUndo({ type: "doc_trash", documentId: "d", restored: true }), true);
    for (const s of [{ type: "doc_move" }, { type: "db_rows_trash" }, { type: "db_row_values" }, { type: "conversation_pref" }, { type: "timelog_delete" }, { type: "doc_comment_delete" }]) assert.equal(isExternalUndo(s as never), false, s.type);
  });
});

describe("治理中心归类", () => {
  it("信任策略页按业务模块收录全部新增写动作（工作流单独成域）", () => {
    const listed = trustCatalog().flatMap((g) => g.actions.map((a) => a.name));
    for (const n of NEW_ACTIONS.filter((x) => aiActionMeta(x)!.access === "write")) assert.ok(listed.includes(n), n);
    assert.equal(trustCatalog().length, 8);
  });

  it("待拍板收件箱的业务模块筛选：新增动作归入对应模块（公告 / 撤回 → 审批日程，建群 → IM 沟通，转单 / 回款 → 客户商机）", () => {
    const mod = (n: string) => moduleOfDomain(domainOfAction(n));
    assert.deepEqual(
      ["oa_publish_announcement", "im_create_group", "crm_record_payment", "crm_convert_opportunity_to_order", "docs_insert_database_rows", "pms_log_work_hours"].map(mod),
      ["oa", "im", "crm", "crm", "docs", "pms"],
    );
  });
});

describe("Hermes MCP tools/list 全量导出与标准工具集", () => {
  it("启用标准工具集时 MCP tools/list 导出全部 56 个业务动作：顶层 object、拒绝多余字段、带必填 oa_session", () => {
    const tools = mcpToolDefs(AI_STANDARD_AGENT_TOOLS, MCP_SESSION_ARG);
    const names = tools.map((t) => t.name);
    for (const n of AI_ACTION_NAMES) assert.ok(names.includes(n), n);
    assert.ok(names.length >= 57);
    for (const t of tools.filter((x) => (AI_ACTION_NAMES as string[]).includes(x.name))) {
      assert.equal(t.inputSchema.type, "object", t.name);
      assert.equal(t.inputSchema.additionalProperties, false, t.name);
      assert.ok((t.inputSchema.required as string[]).includes(MCP_SESSION_ARG), t.name);
    }
    const pay = tools.find((t) => t.name === "crm_record_payment")!;
    assert.equal(pay.title, "登记回款");
    assert.match(pay.description, /强确认/);
    const rows = tools.find((t) => t.name === "docs_insert_database_rows")!.inputSchema as { properties: Record<string, { type: string; maxItems: number }> };
    assert.deepEqual([rows.properties.rows.type, rows.properties.rows.maxItems], ["array", 20]);
  });

  it("标准工具集 = 工作台摘要 + 全部业务动作；存量助手一键同步只补齐缺少的新增工具；Agent 保存接受全集", () => {
    assert.deepEqual(AI_STANDARD_AGENT_TOOLS, ["get_my_workbench_summary", ...AI_ACTION_NAMES]);
    const phase3 = AI_STANDARD_AGENT_TOOLS.filter((n) => !NEW_ACTIONS.includes(n));
    assert.deepEqual([...missingStandardTools(phase3)].sort(), [...NEW_ACTIONS].sort());
    assert.deepEqual(missingStandardTools(AI_STANDARD_AGENT_TOOLS), []);
    assert.equal(missingStandardTools([...AI_DEFAULT_AGENT_TOOLS]).length, AI_STANDARD_AGENT_TOOLS.length - AI_DEFAULT_AGENT_TOOLS.length);
    assert.equal(createAgentSchema.safeParse({ name: "a", avatarColor: "#337ea9", providerId: "p", visibility: "PRIVATE", enabledTools: AI_STANDARD_AGENT_TOOLS }).success, true);
  });
});

describe("高频协作场景模板（Scenario Playbooks）", () => {
  it("内置 6 个模板：提示词以「【场景模板：」开头，涉及的动作都在目录中", () => {
    assert.deepEqual(STUDIO_PLAYBOOKS.map((p) => p.key), ["meeting_minutes", "database_batch", "project_kickoff", "customer_visit", "weekly_report", "health_check"]);
    for (const p of STUDIO_PLAYBOOKS) {
      assert.match(p.prompt, /^【场景模板：/, p.key);
      for (const a of p.actions) assert.ok((AI_ACTION_NAMES as string[]).includes(a), `${p.key}:${a}`);
    }
    assert.match(playbookByKey("project_kickoff")!.prompt, /\{\{\$step\.0\.projectId\}\}/);
    assert.equal(playbookByKey("nope"), null);
  });

  it("按用户实际拥有的模块权限与应用启停动态展示", () => {
    assert.equal(availablePlaybooks(["admin"]).length, 6);
    assert.deepEqual(availablePlaybooks(["docs:view", "docs:edit"]).map((p) => p.key), ["database_batch", "weekly_report"]);
    assert.deepEqual(availablePlaybooks(["crm:view", "crm:write", "oa:view"]).map((p) => p.key), ["customer_visit", "health_check"]);
    assert.deepEqual(availablePlaybooks(["pms:view", "pms:write"], ["pms"]).map((p) => p.key), [], "项目应用停用时不展示");
    assert.deepEqual(availablePlaybooks([]), []);
  });
});

describe("多维表格：人类可读值 → 存储值（typed-input 纯函数）", () => {
  it("findProperty：按 id / 名称（忽略大小写）匹配，已删除字段不参与，title / 标题 别名指向标题字段", () => {
    assert.equal(findProperty(PROPS, "状态")?.id, "s");
    assert.equal(findProperty(PROPS, " s ")?.id, "s");
    assert.equal(findProperty(PROPS, "title")?.id, "t");
    assert.equal(findProperty(PROPS, "旧字段"), null);
    assert.deepEqual([isWritableProperty(def("t")), isWritableProperty(def("r")), isWritableProperty(def("x"))], [true, false, true]);
  });

  it("单选 / 多选按选项名称（大小写不敏感）或 id；多选支持顿号与逗号分隔；未知选项列出可选项", () => {
    assert.equal(coerceCellInput(def("s"), "open", ctx), "o1");
    assert.equal(coerceCellInput(def("s"), "o2", ctx), "o2");
    assert.deepEqual(coerceCellInput(def("m"), "前端、后端，前端", ctx), ["a", "b"]);
    assert.deepEqual(coerceCellInput(def("m"), ["后端"], ctx), ["b"]);
    assert.throws(() => coerceCellInput(def("s"), "Done", ctx), (e: unknown) => e instanceof CellInputError && /可选：Open、进行中/.test((e as Error).message));
    assert.throws(() => coerceCellInput(def("s"), ["Open", "进行中"], ctx), /只能填一个选项/);
  });

  it("人员按姓名精确优先、「我」为本人、重名给出候选；数字 / 复选框 / 日期 / 网址规整", () => {
    assert.equal(coerceCellInput(def("p"), "张三", ctx), "u1", "精确匹配优先于包含");
    assert.equal(coerceCellInput(def("p"), "我", ctx), "u3");
    assert.throws(() => coerceCellInput(def("p"), "张", ctx), /匹配到多位/);
    assert.equal(coerceCellInput(def("n"), "¥1,234.5", ctx), 1234.5);
    assert.throws(() => coerceCellInput(def("n"), "很多", ctx), /必须是数字/);
    assert.deepEqual([coerceCellInput(def("c"), "是", ctx), coerceCellInput(def("c"), "false", ctx), coerceCellInput(def("c"), true, ctx)], [true, false, true]);
    assert.equal(coerceCellInput(def("d"), "2026-12-01 至 2026-12-05", ctx), "2026-12-01/2026-12-05");
    assert.equal(coerceCellInput(def("d"), "2026-12-09/2026-12-01", ctx), "2026-12-01/2026-12-09");
    assert.throws(() => coerceCellInput(def("u"), "not a url", ctx), /网址/);
    assert.equal(coerceCellInput(def("x"), "", ctx), null, "空字符串清空");
    assert.throws(() => coerceCellInput(def("x"), "长".repeat(2001), ctx), /不能超过/);
  });

  it("整行转换：标题写入行标题，只读 / 关联字段与未知字段拒绝", () => {
    assert.deepEqual(coerceRowInput(PROPS, { 名称: " 需求 ", 状态: "进行中", 金额: 3 }, ctx), { title: "需求", properties: { s: "o2", n: 3 } });
    assert.throws(() => coerceRowInput(PROPS, { 关联: "x" }, ctx), /只读或关联字段/);
    assert.throws(() => coerceRowInput(PROPS, { 优先级: "高" }, ctx), /没有字段「优先级」/);
  });

  it("筛选条件：选项 / 成员换成 id，相对日期（本周 / today）、运算符别名（>=）与复选框默认条件", () => {
    assert.deepEqual(coerceFilter(PROPS, { field: "状态", value: "进行中" }, ctx), { propertyId: "s", operator: "equals", value: "o2" });
    assert.deepEqual(coerceFilter(PROPS, { field: "负责人", op: "equals", value: "李四" }, ctx), { propertyId: "p", operator: "equals", value: "u3" });
    assert.deepEqual(coerceFilter(PROPS, { field: "日期", op: "equals", value: "本周" }, ctx), { propertyId: "d", operator: "equals", value: "@this_week" });
    assert.deepEqual(coerceFilter(PROPS, { field: "日期", op: "lt", value: "today" }, ctx), { propertyId: "d", operator: "lt", value: "@today" });
    assert.deepEqual(coerceFilter(PROPS, { field: "金额", op: ">=", value: "100" }, ctx), { propertyId: "n", operator: "gte", value: 100 });
    assert.deepEqual(coerceFilter(PROPS, { field: "完成", value: false }, ctx), { propertyId: "c", operator: "is_not_checked" });
    assert.deepEqual(coerceFilter(PROPS, { field: "备注", op: "is_empty" }, ctx), { propertyId: "x", operator: "is_empty" });
    assert.throws(() => coerceFilter(PROPS, { field: "状态", op: "gt", value: "x" }, ctx), /不支持条件/);
    assert.throws(() => coerceFilter(PROPS, { field: "金额", op: "gt" }, ctx), /需要提供 value/);
  });

  it("存储值展示：选项名称、多选、人员姓名、复选框「是 / 否」", () => {
    assert.equal(storedCellText(def("s"), "o2", ctx.members), "进行中");
    assert.equal(storedCellText(def("m"), ["a", "b"], ctx.members), "前端, 后端");
    assert.equal(storedCellText(def("p"), "u1", ctx.members), "张三");
    assert.equal(storedCellText(def("c"), true, ctx.members), "是");
    assert.equal(storedCellText(def("t"), "标题", ctx.members), "标题");
    assert.equal(storedCellText(def("n"), null, ctx.members), "");
  });
});

describe("动作参数 Schema（Zod 单源）", () => {
  it("新增动作的参数 Schema：类型化记录为对象数组（1~20 条），转单明细 1~20 行，筛选最多 10 个条件", () => {
    const ins = actionParameters("docs_insert_database_rows" as never) as { required: string[]; properties: Record<string, { minItems?: number; maxItems?: number }> };
    assert.deepEqual([...ins.required].sort(), ["databaseId", "rows"]);
    assert.deepEqual([ins.properties.rows.minItems, ins.properties.rows.maxItems], [1, 20]);
    const conv = actionParameters("crm_convert_opportunity_to_order" as never) as { properties: Record<string, { maxItems?: number }> };
    assert.equal(conv.properties.items.maxItems, 20);
    const q = actionParameters("docs_query_database_rows" as never) as { properties: Record<string, { maxItems?: number }> };
    assert.equal(q.properties.filters.maxItems, 10);
    assert.ok(AI_ACTION_DEFS.filter((d) => NEW_ACTIONS.includes(d.name)).every((d) => d.legacyAliases.length === 0));
  });
});
