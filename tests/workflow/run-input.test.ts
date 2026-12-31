// PRJ001-31 A7：试运行输入表单的取值
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TypeDecl } from "@/lib/workflow/core/types";
import { inputControl, parseInputText } from "@/lib/workflow/editor/run-input";

const list = (type: "string" | "number" | "any"): TypeDecl => ({ type: "array", items: { type } });

describe("parseInputText", () => {
  it("按声明的类型取值", () => {
    assert.deepEqual(parseInputText({ type: "string" }, " 你好 "), { value: " 你好 " });
    assert.deepEqual(parseInputText({ type: "number" }, " 1.5 "), { value: 1.5 });
    assert.deepEqual(parseInputText({ type: "boolean" }, "false"), { value: false });
    assert.deepEqual(parseInputText(list("string"), "甲\n\n 乙 "), { value: ["甲", "乙"] });
    assert.deepEqual(parseInputText(list("number"), "1\n2"), { value: [1, 2] });
    assert.deepEqual(parseInputText(list("any"), '[{"a":1}]'), { value: [{ a: 1 }] });
    assert.equal(inputControl(list("any")), "json");
  });

  it("没填与填错分开", () => {
    for (const type of [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "any" }, list("string")] as TypeDecl[]) assert.deepEqual(parseInputText(type, "  "), { value: undefined });
    for (const [type, text] of [[{ type: "number" }, "一"], [list("number"), "1\n二"], [{ type: "any" }, "{a"]] as [TypeDecl, string][]) assert.ok("error" in parseInputText(type, text));
  });
});
