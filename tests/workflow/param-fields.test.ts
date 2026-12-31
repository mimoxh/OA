// 工单 110：参数选择器。声明 → 控件、固定值 ↔ 表达式、选项按本人权限过滤、看不到的不给名称、送审时核对运行身份
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { ParamForm, paramItem } from "@/components/workflow/canvas/param-form/param-form";
import { db } from "@/lib/db";
import { evaluateExpression, parseExpression } from "@/lib/workflow/core/expression";
import { parseDefinition } from "@/lib/workflow/core/schema";
import { approvalParamFields, fixedToSource, isOpaqueId, paramFieldsOf, sourceToFixed, type FixedValue, type ParamControl } from "@/lib/workflow/editor/param-fields";
import { createEditorStore } from "@/lib/workflow/editor/store";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { PARAM_OPTIONS_PAGE, describeParamOptions, listParamOptions, loadEditorOptions } from "@/lib/workflow/server/editor-options";
import { WorkflowDefinitionError } from "@/lib/workflow/server/definitions";
import { workflowActionOptions } from "@/lib/workflow/server/nodes";
import { previewWorkflowPublish } from "@/lib/workflow/server/publish";
import { action, def, end, raw, start } from "./core/helpers";

const controls = (schema: unknown) => Object.fromEntries(paramFieldsOf(schema).map((f) => [f.key, f.control]));
const TEXT: ParamControl = { kind: "text", multiline: false };
const EXPR: ParamControl = { kind: "expression" };
const JSON_INPUT: ParamControl = { kind: "json" };

describe("paramFieldsOf", () => {
  it("按类型给出控件，保留顺序、必填与说明", () => {
    const fields = paramFieldsOf({
      type: "object",
      properties: { q: { type: "string", title: "关键词", description: "要找什么" }, n: { type: "integer", minimum: 1, maximum: 50 }, x: { type: "number" }, on: { type: "boolean" }, day: { type: "string", format: "date" }, body: { type: "string", maxLength: 5000 } },
      required: ["n"],
    });
    assert.deepEqual(fields.map((f) => [f.key, f.label, f.description, f.required, f.type.type]), [["q", "关键词", "要找什么", false, "string"], ["n", null, null, true, "number"], ["x", null, null, false, "number"], ["on", null, null, false, "boolean"], ["day", null, null, false, "string"], ["body", null, null, false, "string"]]);
    assert.deepEqual(fields.map((f) => f.control), [TEXT, { kind: "number", integer: true, min: 1, max: 50 }, { kind: "number", integer: false }, { kind: "switch" }, { kind: "date", time: false }, { kind: "text", multiline: true }]);
  });
  it("枚举单选与多选；可空类型按去掉空值后的类型", () => {
    const options = [{ value: "a", label: "a" }, { value: "b", label: "b" }];
    assert.deepEqual(controls({ properties: { e: { type: "string", enum: ["a", "b"] }, m: { type: "array", items: { enum: ["a", "b"] } }, n: { enum: [1, 2, null] }, c: { const: "only" }, p: { anyOf: [{ type: "integer" }, { type: "null" }] }, t: { type: ["string", "null"] } } }), {
      e: { kind: "select", options, multiple: false },
      m: { kind: "select", options, multiple: true },
      n: { kind: "select", options: [{ value: 1, label: "1" }, { value: 2, label: "2" }], multiple: false },
      c: { kind: "select", options: [{ value: "only", label: "only" }], multiple: false },
      p: { kind: "number", integer: true },
      t: TEXT,
    });
  });
  it("没有对应控件的填 JSON；外部声明写错也不抛错", () => {
    assert.deepEqual(controls({ properties: { o: { type: "object", properties: {} }, l: { type: "array", items: { type: "string" } }, u: { anyOf: [{ type: "string" }, { type: "number" }] }, r: { $ref: "#/x" }, z: true, e: { enum: [{ a: 1 }] }, d: { type: "string", format: "date-time" } } }), { o: JSON_INPUT, l: { kind: "list", item: TEXT }, u: JSON_INPUT, r: JSON_INPUT, z: JSON_INPUT, e: JSON_INPUT, d: TEXT });
    for (const bad of [null, "x", 1, [], {}, { properties: null }, { properties: [] }]) assert.deepEqual(paramFieldsOf(bad), []);
    assert.deepEqual(paramFieldsOf(JSON.parse('{"properties":{"__proto__":{"type":"string"},"constructor":{},"ok":{"type":"string"}},"required":"ok"}')).map((f) => [f.key, f.required]), [["ok", false]]);
  });
  it("外部声明不能自称是人员或文档，只有调用方给的提示才算", () => {
    const schema = { properties: { who: { type: "string", ref: "user", "x-oa-ref": "user" }, many: { type: "array", items: { type: "string" } } } };
    assert.deepEqual(controls(schema), { who: TEXT, many: { kind: "list", item: TEXT } });
    assert.deepEqual(paramFieldsOf(schema, () => ({ ref: "user" })).map((f) => f.control), [{ kind: "ref", entity: "user", multiple: false }, { kind: "ref", entity: "user", multiple: true }]);
  });
  it("OA 动作：只有动作认编号的参数才用选择器", () => {
    const refs = workflowActionOptions().flatMap((a) => a.fields.flatMap((f) => (f.control.kind === "ref" ? [`${a.key}.${f.key}:${f.control.entity}${f.control.multiple ? "[]" : ""}`] : [])));
    assert.deepEqual(refs.sort(), [
      "calendar_check_availability.users:user[]", "calendar_create_event.attendees:user[]", "calendar_update_event.addAttendees:user[]",
      "crm_upsert_customer.owner:user", "crm_upsert_opportunity.owner:user",
      "docs_add_comment.documentId:document", "docs_create_page.parentId:document", "docs_list_tree.parentId:document", "docs_move_document.documentId:document", "docs_move_document.parentId:document", "docs_patch_content.documentId:document", "docs_read.documentId:document", "docs_trash_document.documentId:document",
      "im_add_group_members.members:user[]", "im_create_group.members:user[]",
      "pms_add_task_attachments.docIds:document[]", "pms_create_milestone.project:project", "pms_create_project.members:user[]", "pms_create_project.owner:user",
      "pms_create_task.assignee:user", "pms_create_task.collaborators:user[]", "pms_create_task.project:project", "pms_get_project_detail.project:project", "pms_list_tasks.assignee:user", "pms_list_tasks.project:project",
      "pms_update_milestone.project:project", "pms_update_task.assignee:user", "pms_update_task.project:project",
    ]);
    const task = Object.fromEntries(workflowActionOptions().find((a) => a.key === "pms_create_task")!.fields.map((f) => [f.key, f.control]));
    assert.deepEqual(task.dueDate, { kind: "date", time: false });
    assert.deepEqual(task.priority, { kind: "select", multiple: false, options: [{ value: "LOW", label: "低" }, { value: "MEDIUM", label: "中" }, { value: "HIGH", label: "高" }, { value: "URGENT", label: "紧急" }] });
    assert.ok(task.subtasks.kind === "list" && task.subtasks.item.kind === "object");
    const event = workflowActionOptions().find((a) => a.key === "calendar_create_event")!.fields;
    assert.deepEqual(event.find((f) => f.key === "startAt")?.control, { kind: "date", time: true });
  });
  it("fields 与 params 一一对应", () => {
    for (const a of workflowActionOptions()) assert.deepEqual(a.fields.map(({ key, required, type }) => ({ key, required, type })), a.params.map(({ key, required, type }) => ({ key, required, type })), a.key);
  });
  it("审批表单字段", () => {
    const fields = [["t", "text"], ["a", "textarea"], ["n", "number"], ["d", "date"], ["u", "user"], ["s", "select"], ["e", "select"], ["z", "新类型"]].map(([name, type]) => ({ name, label: `「${name}」`, type, required: name === "t", ...(name === "s" ? { options: ["甲", "乙"] } : {}) }));
    const out = approvalParamFields(fields);
    assert.deepEqual(out.map((f) => f.control), [TEXT, { kind: "text", multiline: true }, { kind: "number", integer: false, min: 0 }, { kind: "date", time: false }, { kind: "ref", entity: "user", multiple: false }, { kind: "select", multiple: false, options: [{ value: "甲", label: "甲" }, { value: "乙", label: "乙" }] }, TEXT, TEXT]);
    assert.deepEqual([out[0].key, out[0].label, out[0].required, out[1].required], ["t", "「t」", true, false]);
  });
});

describe("固定值 ↔ 表达式", () => {
  const NUM: ParamControl = { kind: "number", integer: false };
  const DATE: ParamControl = { kind: "date", time: false };
  const PICK: ParamControl = { kind: "select", multiple: false, options: [{ value: "a", label: "甲" }, { value: 2, label: "二" }] };
  const USER: ParamControl = { kind: "ref", entity: "user", multiple: false };
  const USERS: ParamControl = { kind: "ref", entity: "user", multiple: true };
  it("写出的表达式求值后就是所填的值，读回来不变", () => {
    const cases: [ParamControl, FixedValue, unknown][] = [
      [TEXT, '引号" 反斜杠\\b 换行\n制表\t\b\f\u0001 {{ }} \u2028 😀', '引号" 反斜杠\\b 换行\n制表\t\b\f\u0001 {{ }} \u2028 😀'],
      [NUM, "-1.50", -1.5],
      [{ kind: "number", integer: true }, "7", 7],
      [{ kind: "switch" }, false, false],
      [DATE, "2026-05-01", "2026-05-01"],
      [{ kind: "date", time: true }, "2026-05-01 09:30", "2026-05-01 09:30"],
      [PICK, "a", "a"],
      [PICK, 2, 2],
      [{ ...PICK, multiple: true } as ParamControl, ["a", 2], ["a", 2]],
      [USER, "u1", "u1"],
      [USERS, ["u1", "u2"], ["u1", "u2"]],
    ];
    for (const [control, value, want] of cases) {
      const source = fixedToSource(control, value);
      assert.deepEqual(evaluateExpression(parseExpression(source), { nodes: {}, loops: {} }), want, source);
      assert.deepEqual(sourceToFixed(control, source), value, source);
    }
    assert.equal(fixedToSource(USERS, []), "");
    assert.equal(fixedToSource(TEXT, ""), "");
  });
  it("不是同类固定值的一律当变量", () => {
    const rows: [ParamControl, string[]][] = [
      [TEXT, ["nodes.start.topic", '"a" + "b"', "1", "true", "null", '""', '"没写完', "[\"a\"]", ""]],
      [NUM, ["nodes.start.count", '"1"', "1 + 1", "--1", "1e3"]],
      [{ kind: "number", integer: true }, ["1.5"]],
      [{ kind: "switch" }, ['"true"', "!true", "null"]],
      [DATE, ['"明天"', '"2026-5-1"', '"2026-05-01 09:00"', '"2026-02-30"', "date(0)"]],
      [PICK, ['"b"', '"2"', "nodes.start.p"]],
      [USERS, ['"u1"', "[]", '["u1", nodes.start.topic]', "map([1], x => str(x))"]],
      [EXPR, ['"x"', "1"]],
    ];
    for (const [control, sources] of rows) for (const s of sources) assert.equal(sourceToFixed(control, s), null, `${control.kind} ${s}`);
  });
  it("手写的姓名、编码不当成编号", () => {
    for (const s of ["张三", "我", "Tom", "zhangsan", "a@b.c", "P-2024-001", ""]) assert.equal(isOpaqueId(s), false, s);
    for (const s of ["cmh3x9k2p0001l508abcd1234", "clx0a1b2c3d4e5f6g7h8i9j0k"]) assert.equal(isOpaqueId(s), true, s);
  });
});

const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "ai:use"];
const ID = { gone: "cgone00000000000000000001", secret: "csecret000000000000000001", priv: "cpriv00000000000000000001", doc: "cdoc000000000000000000001", trash: "ctrash0000000000000000001", mine: "cmine00000000000000000001", open: "copen00000000000000000001", off: "coff000000000000000000001", bot: "cbot000000000000000000001" };
const SECRET = /机密|离职|回收站里|个人笔记/;
const list = (user: string, entity: "user" | "project" | "document", over: { q?: string; page?: number } = {}) => listParamOptions(db, user, "wf", { entity, q: "", page: 0, ...over });
const describeIds = (user: string, entity: "user" | "project" | "document", ids: string[]) => describeParamOptions(db, user, "wf", { entity, ids });

before(async () => {
  const add = async (id: string, perms: readonly string[], extra: Record<string, unknown> = {}) => {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2, dataScopes: JSON.stringify({ pms: "SELF" }) } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}`, ...extra } });
  };
  await add("editor", [...PERMS, "pms:view", "docs:view", "oa:view"]);
  await add("other", [...PERMS, "pms:view", "docs:view", "oa:view"]);
  await add("limited", PERMS);
  await add("viewer", ["workflow:view", "pms:view", "docs:view"]);
  await add("outsider", [...PERMS, "pms:view", "docs:view"]);
  await add(ID.off, [], { name: "离职的人", active: false });
  await add(ID.bot, [], { name: "机密机器人", isBot: true });
  await db.user.createMany({ data: Array.from({ length: PARAM_OPTIONS_PAGE + 5 }, (_, i) => ({ id: `m${i}`, email: `m${i}@x.test`, name: `同事${String(i).padStart(2, "0")}`, passwordHash: "h", roleId: "role-limited" })) });
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
  await db.project.create({ data: { id: ID.open, code: "P-1", name: "公开项目", ownerId: "other", visibility: "PUBLIC" } });
  await db.project.create({ data: { id: ID.secret, code: "P-2", name: "机密项目", ownerId: "other", visibility: "PRIVATE" } });
  await db.space.create({ data: { id: "s-open", name: "团队空间", visibility: "PUBLIC", createdById: "other" } });
  await db.space.create({ data: { id: "s-priv", name: "机密空间", visibility: "PRIVATE", createdById: "other" } });
  await db.space.create({ data: { id: "s-mine", name: "x", visibility: "PRIVATE", createdById: "editor", ownerId: "editor" } });
  const doc = (id: string, spaceId: string, title: string, extra: Record<string, unknown> = {}) => db.document.create({ data: { id, spaceId, title, createdById: "other", ...extra } });
  await doc(ID.doc, "s-open", "周报模板");
  await doc(ID.priv, "s-priv", "机密文档");
  await doc(ID.trash, "s-open", "回收站里的文档", { deletedAt: new Date() });
  await doc(ID.mine, "s-mine", "个人笔记");
  await db.approvalFlow.create({ data: { key: "expense", name: "报销", formSchema: JSON.stringify([{ name: "who", label: "经办人", type: "user", required: true }]), steps: "[]" } });
  await db.workflow.create({ data: { id: "wf", name: "流程", ownerId: "editor", draftJson: "{}", members: { create: [{ userId: "viewer", role: "VIEWER" }, { userId: "limited", role: "EDITOR" }, { userId: "other", role: "EDITOR" }] } } });
});

describe("选项接口", () => {
  it("人员：只有在职真人，分页不重不漏，可搜索", async () => {
    const pages = [await list("editor", "user", { q: "同事" }), await list("editor", "user", { q: "同事", page: 1 })];
    assert.deepEqual(pages.map((p) => [p.items.length, p.hasMore]), [[PARAM_OPTIONS_PAGE, true], [5, false]]);
    assert.equal(new Set(pages.flatMap((p) => p.items.map((i) => i.id))).size, PARAM_OPTIONS_PAGE + 5);
    assert.doesNotMatch(JSON.stringify([await list("editor", "user"), await list("editor", "user", { page: 1 })]), SECRET);
    assert.deepEqual((await list("editor", "user", { q: "离职" })).items, []);
    assert.doesNotMatch(JSON.stringify(pages), /@x\.test/, "不带邮箱");
  });
  it("项目与文档：按本人的数据范围，看不到的搜也搜不到", async () => {
    assert.deepEqual((await list("editor", "project")).items.map((i) => [i.id, i.name, i.detail]), [[ID.open, "公开项目", "P-1"]]);
    assert.deepEqual((await list("other", "project")).items.map((i) => i.id).sort(), [ID.open, ID.secret].sort());
    assert.deepEqual((await list("editor", "project", { q: "P-1" })).items.map((i) => i.id), [ID.open]);
    assert.deepEqual((await list("editor", "document")).items.map((i) => i.id).sort(), [ID.doc, ID.mine].sort());
    for (const entity of ["project", "document"] as const) assert.deepEqual((await list("editor", entity, { q: "机密" })).items, [], entity);
    assert.deepEqual((await list("limited", "project")).items, []);
    assert.deepEqual((await list("limited", "document")).items, []);
  });
  it("应用停用后没有选项", async () => {
    await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: false }, update: { enabled: false } });
    try {
      assert.deepEqual((await list("editor", "project")).items, []);
      assert.deepEqual(await describeIds("editor", "project", [ID.open]), []);
    } finally {
      await db.appSetting.delete({ where: { key: "pms" } });
    }
  });
  it("编号换名称：删除的、停用的、无权看的都不返回，也分不清是哪一种", async () => {
    assert.deepEqual((await describeIds("editor", "project", [ID.open, ID.secret, ID.gone])).map((i) => [i.id, i.name]), [[ID.open, "公开项目"]]);
    assert.deepEqual((await describeIds("editor", "document", [ID.doc, ID.priv, ID.trash, ID.gone])).map((i) => i.name), ["周报模板"]);
    assert.deepEqual((await describeIds("editor", "user", ["other", ID.off, ID.bot, ID.gone])).map((i) => i.name), ["other"]);
    assert.deepEqual(await describeIds("other", "document", [ID.mine]), [], "别人的个人文档");
    assert.deepEqual(await describeIds("editor", "project", ["公开项目", "P-1"]), [], "只认编号");
  });
  it("列选项要能编辑流程，看名称要能看流程", async () => {
    const denied = async (p: Promise<unknown>) => assert.rejects(p, WorkflowAccessError);
    await denied(list("viewer", "user"));
    await denied(list("outsider", "user"));
    await denied(describeIds("outsider", "user", ["other"]));
    assert.deepEqual((await describeIds("viewer", "project", [ID.open, ID.secret])).map((i) => i.id), [ID.open]);
  });
});

describe("送审时核对运行身份", () => {
  const issuesFor = async (user: string, args: { key: string; value: string }[], node = action("a", "pms_list_tasks", args)) => {
    const { draftRevision } = await db.workflow.update({ where: { id: "wf" }, data: { draftRevision: { increment: 1 }, draftJson: JSON.stringify(def([start(), node, end()], ["start>a", "a>end"])) } });
    try {
      await previewWorkflowPublish(db, user, "wf", { baseRevision: draftRevision });
      return [];
    } catch (e) {
      assert.ok(e instanceof WorkflowDefinitionError, String(e));
      assert.doesNotMatch(JSON.stringify([e.message, e.issues]), SECRET);
      return (e.issues ?? []).map((i) => `${i.nodeId}|${i.field}|${i.code}`);
    }
  };
  it("别人选得到、运行身份看不到的对象，定位到参数并且不带名称", async () => {
    const project = [{ key: "project", value: JSON.stringify(ID.secret) }];
    assert.deepEqual(await issuesFor("other", project), []);
    assert.deepEqual(await issuesFor("editor", project), ["a|config.args.0.value|node_not_available"]);
    assert.deepEqual(await issuesFor("editor", [{ key: "keyword", value: '"x"' }, { key: "assignee", value: JSON.stringify(ID.off) }]), ["a|config.args.1.value|node_not_available"]);
  });
  it("变量、手写的姓名与项目编号不拦", async () => {
    for (const args of [[{ key: "project", value: "nodes.start.topic" }], [{ key: "assignee", value: '"张三"' }], [{ key: "project", value: '"P-1"' }], [{ key: "keyword", value: JSON.stringify(ID.gone) }]]) assert.deepEqual(await issuesFor("editor", args), [], JSON.stringify(args));
  });
  it("审批表单里的成员同样核对", async () => {
    const approval = (who: string) => ({ ...raw("a", "approval", { flowKey: "expense", title: "报销", args: [{ key: "who", value: JSON.stringify(who) }] }) });
    const d = async (who: string) => {
      const node = approval(who);
      const { draftRevision } = await db.workflow.update({ where: { id: "wf" }, data: { draftRevision: { increment: 1 }, draftJson: JSON.stringify(def([start(), node, end()], ["start>a", "a>end", "a:rejected>end"])) } });
      return previewWorkflowPublish(db, "editor", "wf", { baseRevision: draftRevision }).then(() => [], (e: WorkflowDefinitionError) => (e.issues ?? []).map((i) => i.field));
    };
    assert.deepEqual(await d("other"), []);
    assert.deepEqual(await d(ID.off), ["config.args.0.value"]);
  });
});

describe("打开旧流程", () => {
  it("表达式原样显示为变量，看不到的显示不可用；不产生改动", async () => {
    const options = await loadEditorOptions(db, "editor");
    const args = [
      { key: "title", value: "nodes.start.topic  +  '!'" },
      { key: "assignee", value: '"张三"' },
      { key: "project", value: JSON.stringify(ID.secret) },
      { key: "priority", value: '"HIGH"' },
      { key: "旧参数", value: "nodes.start.count" },
    ];
    const parsed = parseDefinition(def([start(), action("a", "pms_create_task", args), end()], ["start>a", "a>end"]));
    assert.ok(parsed.ok);
    const { definition } = parsed;
    const before = JSON.stringify(definition);
    const store = createEditorStore({ definition, revision: 3, recovered: null });
    const changes: unknown[] = [];
    const context = { workflowId: "wf", store, canEdit: true, options, catalog: new Map(), issues: [] } as unknown as EditorContextValue;
    const params = options.actions.find((a) => a.key === "pms_create_task")!.fields.map(paramItem);
    const html = renderToStaticMarkup(createElement(EditorContext.Provider, { value: context }, createElement(ParamForm, { args, params, onChange: (...x: unknown[]) => void changes.push(x) })));
    const mode = (key: string) => new RegExp(`data-param="${key}" data-param-mode="(\\w+)"`).exec(html)?.[1];
    assert.deepEqual(["title", "assignee", "project", "priority", "dueDate"].map(mode), ["variable", "variable", "fixed", "fixed", "fixed"]);
    assert.match(html, />nodes\.start\.topic {2}\+ {2}&#x27;!&#x27;<\/textarea>/);
    assert.match(html, /旧参数 = nodes\.start\.count/);
    assert.doesNotMatch(html, SECRET);
    assert.deepEqual(changes, []);
    assert.equal(store.definition, definition);
    assert.equal(JSON.stringify(definition), before);
  });
});
