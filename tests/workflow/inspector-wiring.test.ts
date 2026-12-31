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

function render(type: "http" | "skill", config: Record<string, unknown>): string {
  const checked = validateDefinition(def([start(), raw("x", type, config), end()], ["start>x", "x>end"]), { mode: "draft" });
  assert.ok(checked.ok, JSON.stringify(checked));
  const store = createEditorStore({ definition: checked.definition, revision: 0 });
  store.select(["x"]);
  const options = { agents: [], actions: [], connections: [], tools: [], approvalFlows: [], skills: [SKILL] };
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
    assert.match(render("http", { connectionId: "c", method: "GET", url: "/x", headers: [], body: "" }), /<aside[^>]*class="relative /);
  });

  it("Skill：修订提示在参数之前", () => {
    inOrder(render("skill", { skillId: "s1", args: [], pin: { skillId: "s1", revision: 1 } }), 'data-skill-revision="1"', "升级到最新", "标题");
    inOrder(render("skill", { skillId: "s1", args: [] }), 'data-skill-revision="latest"', "标题");
  });
});
