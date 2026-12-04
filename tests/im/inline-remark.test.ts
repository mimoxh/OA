import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { cleanContactRemark, remarkDraft, remarkKeyIntent } from "@/lib/im/remark-text";
import { CONTACT_REMARK_MAX } from "@/lib/im/types";

const read = (f: string) => fs.readFileSync(path.resolve(f), "utf8");
const editor = read("src/components/im/inline-remark-editor.tsx");
const card = read("src/app/(app)/contacts/member-card.tsx");
const page = read("src/app/(app)/contacts/page.tsx");

describe("行内备注：草稿规则（与服务端规范化一致）", () => {
  it("计数按规范化后的字符，emoji 记 1 个；超过上限标记 tooLong", () => {
    assert.equal(remarkDraft("  老王  ", null).count, 2);
    assert.equal(remarkDraft("😀".repeat(CONTACT_REMARK_MAX), null).tooLong, false);
    const over = remarkDraft("字".repeat(CONTACT_REMARK_MAX + 1), null);
    assert.equal(over.count, CONTACT_REMARK_MAX + 1);
    assert.equal(over.tooLong, true);
  });

  it("空白 / 零宽内容保存即清除；与当前备注相同视为未修改", () => {
    assert.deepEqual(remarkDraft(" \u200b \n", "老王"), { value: "", count: 0, tooLong: false, clears: true, unchanged: false });
    assert.equal(remarkDraft("", null).unchanged, true, "本来就没有备注，留空保存不发请求");
    assert.equal(remarkDraft("  老王 ", "老王").unchanged, true);
    assert.equal(remarkDraft("老 王", "老王").unchanged, false);
    assert.equal(cleanContactRemark("产品\n\t部   老王"), "产品 部 老王");
  });

  it("Enter 保存、Esc 取消；输入法组字中的 Enter 不提交", () => {
    assert.equal(remarkKeyIntent({ key: "Enter" }), "save");
    assert.equal(remarkKeyIntent({ key: "Escape" }), "cancel");
    assert.equal(remarkKeyIntent({ key: "Enter", isComposing: true }), null);
    assert.equal(remarkKeyIntent({ key: "Enter", keyCode: 229 }), null);
    assert.equal(remarkKeyIntent({ key: "a" }), null);
  });
});

describe("行内备注：组件接线", () => {
  it("点击名字进入编辑，输入框自动聚焦并带上现有备注，占位提示「输入备注名…」", () => {
    assert.match(editor, /data-testid="remark-inline-trigger"/);
    assert.match(editor, /onClick=\{\(\) => onEditingChange\(true\)\}/);
    assert.match(editor, /useState\(remark \?\? ""\)/);
    assert.match(editor, /inputRef\.current\?\.focus\(\);\s*inputRef\.current\?\.select\(\);/);
    assert.match(editor, /placeholder="输入备注名…"/);
    assert.match(editor, /添加备注/, "没有备注时提示可添加");
  });

  it("保存 / 取消按钮不抢焦点，失焦不自动保存", () => {
    assert.equal((editor.match(/onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/g) ?? []).length, 2);
    assert.doesNotMatch(editor, /onBlur/);
  });

  it("复用 setContactRemarkAction；空内容传 null 清除；防重复提交；失败保留输入并显示错误", () => {
    assert.match(editor, /setContactRemarkAction\(\{ targetId, remark: draft\.clears \? null : draft\.value \}\)/);
    assert.match(editor, /if \(submitting\.current \|\| draft\.tooLong\) return;/);
    assert.match(editor, /applyRemark\(res\.targetId, res\.remark\)/, "保存后立即更新会话列表 / 聊天头部");
    assert.match(editor, /if \(!r\.ok\) \{\s*setError\(r\.error\);/);
    assert.match(editor, /role=\{error \? "alert" : undefined\}/);
    assert.match(editor, /disabled=\{draft\.tooLong\}/, "超长时禁用保存");
    assert.doesNotMatch(editor, /dangerouslySetInnerHTML/, "备注按纯文本渲染");
  });

  it("资料卡：编辑时 Esc 只退出编辑不关闭弹窗；保存后本地立即显示并刷新通讯录", () => {
    assert.match(card, /<InlineRemarkEditor/);
    assert.match(card, /onEscapeKeyDown=\{\(e\) => \{[\s\S]*?if \(!editing\) return;\s*e\.preventDefault\(\);\s*setEditing\(false\);/);
    assert.match(card, /setSaved\(\{ base: serverRemark, value \}\);\s*router\.refresh\(\);/);
    assert.doesNotMatch(card, /RemarkDialog/, "资料卡不再弹二级对话框");
  });

  it("不能给自己备注：自己的资料卡不显示编辑入口和备注栏", () => {
    assert.match(page, /canRemark=\{u\.id !== user\.id\}/);
    assert.match(card, /\{canRemark \? \(\s*<InlineRemarkEditor/);
    assert.match(card, /\{canRemark && !editing && \(/);
    assert.match(card, /\{canRemark && \(\s*<Properties>/);
  });
});
