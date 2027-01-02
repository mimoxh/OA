// #238：OA 动作节点的 config.module。只影响名称与可选动作；没有 module 的定义与哈希不变，执行、判级、出口与安全检查都不看它
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AI_ACTION_DEFS, aiActionMeta } from "@/lib/ai/actions/catalog";
import { ACTION_MODULES, ACTION_MODULE_META, actionModuleGuide, moduleIssues, moduleOfAction, type ActionModule } from "@/lib/workflow/core/action-modules";
import { applyPatch } from "@/lib/workflow/core/patch";
import { parseDefinition } from "@/lib/workflow/core/schema";
import type { ValidateMode, WorkflowDefinition } from "@/lib/workflow/core/types";
import { untrustedSystemIssues } from "@/lib/workflow/core/untrusted";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { outletsOf } from "@/lib/workflow/editor/node-catalog";
import { workflowActionCatalog } from "@/lib/workflow/server/nodes";
import { summarizeVersionSideEffects } from "@/lib/workflow/server/publish";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { def, end, raw, start, type RawNode } from "./core/helpers";
import legacy from "./fixtures/legacy-action.json";

/** 动作换了域，存量流程里写好的 module 就对不上：改这张表之前先想好它们怎么办 */
const ACTIONS: Record<ActionModule, string[]> = {
  im: ["im_list_conversations", "im_read_messages", "im_search_messages", "im_send_message", "im_create_group", "im_add_group_members", "im_update_group", "im_update_conversation_pref"],
  docs: [
    "docs_list_spaces", "docs_list_tree", "docs_search", "docs_read", "docs_read_deliverable", "docs_get_database_schema", "docs_query_database_rows", "docs_create_page",
    "docs_patch_content", "docs_insert_database_rows", "docs_update_database_row", "docs_delete_database_row", "docs_move_document", "docs_trash_document", "docs_restore_document", "docs_add_comment",
  ],
  calendar: ["calendar_list_events", "calendar_check_availability", "calendar_create_event", "calendar_update_event", "calendar_respond_event"],
  oa: ["oa_list_approval_flows", "oa_get_approval_detail", "oa_list_announcements", "oa_submit_approval", "oa_withdraw_approval", "oa_publish_announcement", "oa_decide_approval"],
  pms: ["pms_list_tasks", "pms_get_project_detail", "pms_create_task", "pms_update_task", "pms_create_project", "pms_create_milestone", "pms_update_milestone", "pms_log_work_hours", "pms_add_task_comment", "pms_add_task_attachments"],
  crm: ["crm_get_customer_360", "crm_upsert_customer", "crm_upsert_opportunity", "crm_change_opportunity_stage", "crm_create_followup", "crm_create_contact", "crm_update_contact", "crm_convert_opportunity_to_order", "crm_record_payment"],
  org: ["org_search_directory", "inbox_triage_notifications"],
};
const ALL = ACTION_MODULES.flatMap((module) => ACTIONS[module].map((key) => ({ module, key })));
const catalog = workflowActionCatalog();

const act = (id: string, actionKey: string, module?: string, args: { key: string; value: string }[] = []): RawNode => raw(id, "action", { ...(module === undefined ? {} : { module }), actionKey, args });
const line = (...nodes: RawNode[]) => def([start([]), ...nodes, end()], ["start", ...nodes.map((n) => n.id), "end"].slice(1).map((id, i) => `${["start", ...nodes.map((n) => n.id)][i]}>${id}`));
const parsed = (d: unknown): WorkflowDefinition => {
  const r = parseDefinition(d);
  assert.ok(r.ok, JSON.stringify(r.issues));
  return r.definition;
};
const publish = (d: unknown, mode: ValidateMode = "publish") => validateDefinition(d, { mode, actions: catalog }).issues;

describe("模块与动作目录", () => {
  it("7 个模块恰好覆盖流程能用的 57 个动作；动作换域会在这里失败：它影响存量流程的 module", () => {
    assert.deepEqual(ALL.map((a) => a.key).sort(), [...catalog.keys()].sort());
    assert.equal(ALL.length, 57);
    assert.deepEqual(Object.fromEntries(ALL.map(({ key }) => [key, moduleOfAction(key)])), Object.fromEntries(ALL.map(({ key, module }) => [key, module])));
    for (const m of ACTION_MODULES) assert.ok(ACTION_MODULE_META[m].label && ACTION_MODULE_META[m].hint, m);
  });

  it("操作工作流自身的动作与复合计划不属于任何模块，不存在的动作也一样", () => {
    const excluded = AI_ACTION_DEFS.filter((d) => !catalog.has(d.name)).map((d) => d.name);
    assert.equal(excluded.length, 11);
    for (const name of [...excluded, "gone", "", "constructor"]) assert.equal(moduleOfAction(name), null, name);
  });

  it("给 AI 的说明含全部模块与动作 ID，不含被排除的", () => {
    for (const detail of ["full", "keys"] as const) {
      const words = new Set(actionModuleGuide(detail).match(/[a-z]+(?:_[a-z0-9]+)+/g));
      assert.deepEqual([...words].sort(), ALL.map((a) => a.key).sort(), detail);
      for (const m of ACTION_MODULES) assert.ok(actionModuleGuide(detail).includes(ACTION_MODULE_META[m].label), m);
    }
  });
});

describe("结构", () => {
  it("没有 module 的定义：解析后逐字节相同，哈希等于改动之前存进库里的", () => {
    const d = parsed(legacy.definition);
    assert.equal(JSON.stringify(d), JSON.stringify(legacy.definition));
    assert.equal(definitionHash(d), legacy.contentHash);
  });

  it("7 个值都能读；别的值一律不合法", () => {
    for (const m of ACTION_MODULES) assert.equal(parsed(line(act("a", "", m))).nodes.find((n) => n.type === "action")!.config.module, m);
    for (const m of ["erp", "", "workflow", "plan", "IM", null, 1]) {
      const r = parseDefinition(line(act("a", "", m as string)));
      assert.deepEqual(r.issues.map((i) => [i.code, i.nodeId, i.field]), [["invalid_schema", "a", "config.module"]], String(m));
    }
  });
});

describe("带正确的 module 与不带时结果相同", () => {
  const strip = <T>(v: T): T => JSON.parse(JSON.stringify(v, (k, x) => (k === "module" ? undefined : x)));

  it("57 个动作逐个比较：各阶段校验、出口与审批单", () => {
    for (const { module, key } of ALL) {
      const args = catalog.get(key)!.inputs.filter((i) => i.required).map((i) => ({ key: i.key, value: "nodes.start" }));
      for (const given of [args, []]) {
        const [bare, tagged] = [line(act("a", key, undefined, given)), line(act("a", key, module, given))];
        for (const mode of ["draft", "trial", "publish"] as const) assert.deepEqual(publish(tagged, mode), publish(bare, mode), `${key} ${mode}`);
        const [x, y] = [parsed(bare), parsed(tagged)];
        assert.deepEqual(outletsOf(y.nodes[1]), outletsOf(x.nodes[1]), key);
        assert.deepEqual(strip(summarizeVersionSideEffects(y, [])), summarizeVersionSideEffects(x, []), key);
      }
      // 「未通过」的连线：写动作可以连，查询不行
      const rejected = (m?: string) => publish(def([start([]), act("a", key, m, args), end()], ["start>a", "a>end", "a:rejected>end"]));
      assert.deepEqual(rejected(module), rejected(), key);
      assert.equal(rejected(module).some((i) => i.code === "invalid_edge"), aiActionMeta(key)!.access === "read", key);
    }
  });

  it("外部内容经 OA 动作流进系统提示词：带不带 module 判断一致", () => {
    let blocked = 0;
    for (const { module, key } of ALL) {
      const flow = (m?: string) =>
        line(raw("m", "mcp", { serverId: "s", toolName: "t", args: [] }), act("a", key, m, [{ key: "content", value: "nodes.m.text" }]), raw("x", "ai", { agentId: "helper", system: "{{ json(nodes.a) }}", prompt: "写", output: { mode: "text" } }));
      const [x, y] = [flow(), flow(module)].map((d) => untrustedSystemIssues(parsed(d), { actions: catalog }));
      assert.deepEqual(y, x, key);
      assert.deepEqual(publish(flow(module), "draft"), publish(flow(), "draft"), key);
      blocked += x.length;
    }
    assert.ok(blocked > 0, "用例要真的能触发检查");
  });
});

describe("module 与动作对不上", () => {
  const wrong = line(act("a", "crm_record_payment", "im"));

  it("编辑、检查与送审时报，写明正确的模块；试运行与执行用的 trial 不报", () => {
    for (const mode of ["draft", "publish"] as const) {
      const found = publish(wrong, mode).filter((i) => i.code === "module_mismatch");
      assert.deepEqual(found.map((i) => [i.nodeId, i.field]), [["a", "config.actionKey"]], mode);
      assert.match(found[0].message, /登记回款.*CRM 客户商机.*crm.*IM 沟通/);
    }
    assert.deepEqual(publish(wrong, "trial"), []);
    assert.deepEqual(validateDefinition(wrong, { mode: "draft" }).issues, [], "保存草稿不拦");
  });

  it("只看写了 module、动作也认得的节点", () => {
    const quiet = [act("a", "crm_record_payment"), act("a", "crm_record_payment", "crm"), act("a", "", "im"), act("a", "gone", "im"), act("a", "workflow_list", "im")];
    for (const n of quiet) assert.deepEqual(moduleIssues(parsed(line(n))), [], JSON.stringify(n.config));
    assert.deepEqual(publish(line(act("a", "gone", "im"))).map((i) => i.code), ["unknown_action"]);
  });

  it("还没选动作的模块节点：草稿不报，送审只说请选择动作", () => {
    const d = line(act("a", "", "crm"));
    assert.deepEqual(publish(d, "draft"), []);
    assert.deepEqual(publish(d).map((i) => i.message), ["请选择动作"]);
  });
});

it("补丁：加、改、一起换、写 null 去掉；module 不认识时说明是哪一步", () => {
  const before = parsed(line(act("a", "crm_record_payment", "crm"), act("b", "pms_list_tasks")));
  const config = (ops: unknown[], id: string) => {
    const r = applyPatch(before, ops);
    assert.ok(r.ok, JSON.stringify(r));
    return r.definition.nodes.find((n) => n.id === id)!.config;
  };
  const update = (id: string, config: object) => [{ op: "update_node", id, set: { config } }];
  assert.deepEqual(config(update("a", { module: "im", actionKey: "im_send_message" }), "a"), { module: "im", actionKey: "im_send_message", args: [] });
  assert.deepEqual(config(update("a", { module: null }), "a"), { actionKey: "crm_record_payment", args: [] });
  assert.deepEqual(config(update("b", { actionKey: "pms_create_task" }), "b"), { actionKey: "pms_create_task", args: [] });
  const bad = applyPatch(before, [...update("b", { actionKey: "" }), ...update("a", { module: "erp" })]);
  assert.ok(!bad.ok);
  assert.deepEqual([bad.op, bad.issues[0].code, bad.issues[0].field], [1, "invalid_schema", "config.module"]);
});
