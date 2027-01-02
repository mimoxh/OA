// 合并 112、114 后的接线：节点配置面板里有 HTTP 的状态码分支与 Skill 的修订提示，位置正确
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { Inspector } from "@/components/workflow/canvas/inspector";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { createEditorStore } from "@/lib/workflow/editor/store";
import { def, end, raw, start, str } from "./core/helpers";

const SKILL = { id: "s1", name: "建工单", revision: 3, description: null, kind: "http", params: [{ key: "title", label: "标题", type: str, required: true }] };

const OPTIONS = {
  agents: [], actions: [], connections: [], tools: [], approvalFlows: [], skills: [SKILL], canUseSql: true,
  databases: [{ id: "d1", name: "订单库", kind: "postgres", accessMode: "READ_WRITE" }],
  oaTables: [{ name: "oa_task", label: "项目任务", columns: ["id", "status"] }],
  subflows: [{ id: "wf", name: "自己", version: 1, fields: [] }, { id: "ch", name: "日报汇总", version: 3, fields: [{ key: "topic", label: "主题", type: str, required: true }] }],
};

function render(type: string, config: Record<string, unknown>, extra: Partial<typeof OPTIONS> = {}): string {
  const checked = validateDefinition(def([start(), raw("x", type, config), end()], ["start>x", "x>end"]), { mode: "draft" });
  assert.ok(checked.ok, JSON.stringify(checked));
  const store = createEditorStore({ definition: checked.definition, revision: 0 });
  store.select(["x"]);
  const options = { ...OPTIONS, ...extra };
  const value = { workflowId: "wf", store, canEdit: true, options, catalog: new Map(), issues: [], errors: new Map(), labels: {}, statuses: null, canPaste: false, commands: {} } as unknown as EditorContextValue;
  return renderToStaticMarkup(createElement(EditorContext.Provider, { value }, createElement(Inspector)));
}
function inOrder(html: string, ...texts: string[]) {
  const at = texts.map((t) => html.indexOf(t));
  assert.ok(at.every((p, i) => p >= 0 && (i === 0 || p > at[i - 1])), `${texts.join(" → ")}：${at.join(", ")}`);
}

describe("节点配置面板", () => {
  it("HTTP：状态码分支与模拟响应在请求体之后，GET 也有", () => {
    const http = { connectionId: "c", url: "/x", headers: [], body: "" };
    inOrder(render("http", { ...http, method: "POST" }), "请求体", "按状态码分支");
    inOrder(render("http", { ...http, method: "GET" }), "请求头", "按状态码分支", "默认真实请求");
  });

  it("面板自己定位：里面 sr-only 的标签是绝对定位，否则会撑高整页", () => {
    assert.match(render("http", { connectionId: "c", method: "GET", url: "/x", headers: [], body: "" }), /<aside[^>]*class="[^"]*\brelative /);
  });

  it("Skill：修订提示在参数之前", () => {
    inOrder(render("skill", { skillId: "s1", args: [], pin: { skillId: "s1", revision: 1 } }), 'data-skill-revision="1"', "升级到最新", "标题");
    inOrder(render("skill", { skillId: "s1", args: [] }), 'data-skill-revision="latest"', "标题");
  });

  it("JS：输入、脚本、说明与上限；代码框能按字段定位", () => {
    const html = render("js", { code: "function main(input) { return 1 }", inputs: [{ key: "a", value: "1" }], timeoutMs: 1000, memoryMb: 32 });
    inOrder(html, "输入 a", "function main(input)", "没有网络、文件和环境变量", "超时（毫秒）", "内存（MB）");
    assert.match(html, /<textarea[^>]*data-wf-field="config\.code"/);
    assert.equal(html.split("100 到 30000").length, 2, "范围只写一次");
  });

  it("SQL：OA 数据列出可以查的表，外部数据库可以选择；没有权限时说明", () => {
    const query = { statement: "SELECT 1", params: [], maxRows: 200, timeoutMs: 5000 };
    const oa = render("sql", { source: "oa", ...query });
    inOrder(oa, "数据来源", "SQL 语句", "oa_task", "id, status", "最多返回几行");
    assert.ok(!oa.includes("workflow:manage"));
    const external = render("sql", { source: "external", databaseId: "d1", ...query });
    inOrder(external, "外部数据库", "订单库（PostgreSQL，可写入）", "试运行只检查语句", "SQL 语句");
    assert.ok(!external.includes("oa_task"));
    assert.match(render("sql", { source: "external", databaseId: "gone", ...query }, { canUseSql: false, databases: [], oaTables: [] }), /workflow:manage[\s\S]*已停用、删除或无权查看/);
  });

  it("等待：时长与时刻两种，时刻写明时区", () => {
    inOrder(render("delay", { mode: "duration", amount: 2, unit: "day" }), "等一段时间", "等多久", 'value="2"', "天");
    const until = render("delay", { mode: "until", until: '"2027-05-01 09:30"' });
    assert.match(until, /data-param-mode="fixed"/);
    inOrder(until, "等到", "Asia/Shanghai");
    assert.match(render("delay", { mode: "until", until: "nodes.start.topic" }), /data-param-mode="variable"/);
  });

  it("子流程：列出能运行的流程但不含自己，按它的输入填写参数", () => {
    const html = render("subflow", { workflowId: "ch", args: [{ key: "topic", value: '"周报"' }] });
    inOrder(html, "选择流程", "日报汇总", "v3", "主题");
    assert.ok(!html.includes("自己"));
  });
});
