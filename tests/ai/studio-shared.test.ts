import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inferPagePointer, looksLikeInstruction, normalizePagePointer, studioSessionTitle, studioSuggestions } from "@/lib/ai/studio/shared";
import { checkStepRefs, describeStepRefs, findStepRefs, resolveStepRefs, StepRefError } from "@/lib/ai/actions/plan-shared";

describe("AI Studio 页面情境指针（纯函数）", () => {
  it("按路由兜底推断核心业务页面的情境指针", () => {
    assert.deepEqual(inferPagePointer("/docs/doc_1"), { route: "/docs/doc_1", entityType: "doc", entityId: "doc_1" });
    assert.deepEqual(inferPagePointer("/docs", "space=sp_9"), { route: "/docs", entityType: "space", entityId: "sp_9" });
    assert.deepEqual(inferPagePointer("/docs"), { route: "/docs", entityType: "docs_home", entityId: null });
    assert.deepEqual(inferPagePointer("/pms/projects/p1"), { route: "/pms/projects/p1", entityType: "project", entityId: "p1" });
    assert.equal(inferPagePointer("/pms/my-tasks")?.entityType, "pms_home");
    assert.equal(inferPagePointer("/pms/tasks")?.entityType, "pms_home");
    assert.deepEqual(inferPagePointer("/pms/tasks/t1"), { route: "/pms/tasks/t1", entityType: "task", entityId: "t1" });
    assert.deepEqual(inferPagePointer("/crm/customers/c1"), { route: "/crm/customers/c1", entityType: "customer", entityId: "c1" });
    assert.equal(inferPagePointer("/crm/opportunities/o1")?.entityType, "opportunity");
    assert.equal(inferPagePointer("/crm/customers")?.entityType, "crm_home");
    assert.deepEqual(inferPagePointer("/oa/approvals/a1"), { route: "/oa/approvals/a1", entityType: "approval", entityId: "a1" });
    assert.equal(inferPagePointer("/oa/approvals/new")?.entityType, "approvals", "发起审批页不是某个审批单");
    assert.equal(inferPagePointer("/oa/calendar")?.entityType, "calendar");
    assert.equal(inferPagePointer("/work")?.entityType, "workbench");
    assert.equal(inferPagePointer("/messages/x"), null);
    assert.equal(inferPagePointer("/settings/ai"), null);
    assert.equal(inferPagePointer("/settings/bots"), null);
  });

  it("规整客户端上报的指针：未知类型 / 非法 id 拒绝，列表类页面忽略 id，多余字段（标题 / 正文）一律丢弃", () => {
    assert.equal(normalizePagePointer({ route: "/x", entityType: "evil", entityId: "1" }), null);
    assert.equal(normalizePagePointer({ route: "/docs/1", entityType: "doc", entityId: "../../etc" }), null);
    assert.equal(normalizePagePointer({ route: "/docs/1", entityType: "doc", entityId: null }), null, "具体对象必须带 id");
    assert.deepEqual(normalizePagePointer({ route: "/work", entityType: "workbench", entityId: "zzz" }), { route: "/work", entityType: "workbench", entityId: null });
    assert.deepEqual(normalizePagePointer({ route: "/docs/d1", entityType: "doc", entityId: "d1", title: "伪造标题", content: "伪造正文" }), { route: "/docs/d1", entityType: "doc", entityId: "d1" });
    assert.equal(normalizePagePointer("doc"), null);
  });

  it("情境快捷指令建议按页面类型（含上传文件 / 多维表格）给出；Cmd+K 指令识别；话题标题截断", () => {
    const labels = (x: Parameters<typeof studioSuggestions>[0]) => studioSuggestions(x).map((s) => s.label);
    assert.deepEqual(labels({ entityType: "doc", docKind: "page" }), ["提炼摘要", "润色 / 扩写章节", "从文档拆解待办"]);
    assert.ok(labels({ entityType: "doc", docKind: "file" }).includes("提取关键数据"));
    assert.ok(labels({ entityType: "doc", docKind: "database" }).includes("汇总这张表"));
    assert.deepEqual(labels({ entityType: "project", docKind: null }).slice(0, 2), ["拆解子任务", "汇总逾期风险"]);
    assert.deepEqual(labels({ entityType: "customer", docKind: null }), ["客户 360 简报", "记录跟进并推进商机"]);
    assert.ok(labels({ entityType: "approval", docKind: null }).includes("提炼审批要点"));
    assert.ok(studioSuggestions(null).length > 0);
    assert.equal(looksLikeInstruction("帮我把这篇文档总结一下"), true);
    assert.equal(looksLikeInstruction("把要点拆成待办并约明天下午评审"), true);
    assert.equal(looksLikeInstruction("合同"), false);
    assert.equal(looksLikeInstruction("甲科技"), false);
    assert.equal(studioSessionTitle("  请帮我\n总结  "), "请帮我 总结");
    assert.equal(studioSessionTitle("一".repeat(40)).length, 24);
  });
});

describe("复合计划的步骤引用 {{$step.N.字段}}（纯函数）", () => {
  it("识别模板与整串两种写法、下标两种写法，深度扫描对象与数组", () => {
    const refs = findStepRefs({ a: "{{$step.0.id}}", b: ["x {{ $step[1].taskId }} y"], c: { d: "$step[2].href" }, e: 3, f: "$step.x.id" });
    assert.deepEqual(refs, [
      { step: 0, field: "id" },
      { step: 1, field: "taskId" },
      { step: 2, field: "href" },
    ]);
  });

  it("整串引用替换为原值，嵌在文字中的引用按文本插入；缺少产出时报错", () => {
    const out = { 0: { id: "t1", href: "/pms/projects/p?task=t1", opportunityId: null } } as Record<number, Record<string, string | null>>;
    const lookup = (r: { step: number; field: string }) => (out[r.step] && r.field in out[r.step] ? out[r.step][r.field] : undefined);
    assert.deepEqual(resolveStepRefs({ parentId: "$step.0.id", note: "详见 {{$step.0.href}} 。", list: ["{{$step[0].id}}"], n: 1 }, lookup), {
      parentId: "t1",
      note: "详见 /pms/projects/p?task=t1 。",
      list: ["t1"],
      n: 1,
    });
    assert.equal(resolveStepRefs("$step.0.opportunityId", lookup), null);
    assert.throws(() => resolveStepRefs("{{$step.0.customerId}}", lookup), (e) => e instanceof StepRefError && /第 1 步没有可引用的产出「customerId」/.test((e as Error).message));
    assert.equal(describeStepRefs("父任务 {{$step.0.taskId}}"), "父任务 ‹第 1 步·taskId›");
    assert.equal(describeStepRefs("$step[1].id"), "‹第 2 步·id›");
  });

  it("只能引用前面步骤、且只能引用该动作声明的产出字段；返回依赖步骤", () => {
    const actions = ["docs_create_page", "pms_create_task", "calendar_create_event"];
    assert.deepEqual(checkStepRefs(2, { description: "{{$step.0.href}} {{$step.1.taskId}} {{$step.0.documentId}}" }, actions), [0, 1]);
    assert.deepEqual(checkStepRefs(1, { title: "无引用" }, actions), []);
    assert.throws(() => checkStepRefs(1, { x: "{{$step.1.id}}" }, actions), /只能引用前面步骤/);
    assert.throws(() => checkStepRefs(0, { x: "{{$step.2.id}}" }, actions), /只能引用前面步骤/);
    assert.throws(() => checkStepRefs(2, { x: "{{$step.0.taskId}}" }, actions), /不是第 1 步的产出（可引用：id、documentId、spaceId、title、href）/);
  });
});
