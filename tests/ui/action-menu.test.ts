import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";

describe("ActionMenu：normalizeActionItems 清洗规则", () => {
  it("递归过滤 hidden: true，并自动去除首尾与连续重复的 separator", () => {
    const items: ActionMenuItem[] = [
      { kind: "separator", key: "s0" },
      { key: "hidden-top", label: "隐藏项", hidden: true },
      { kind: "separator", key: "s1" },
      { key: "open", label: "打开" },
      { kind: "separator", key: "s2" },
      { kind: "separator", key: "s3" },
      { key: "hidden-mid", label: "隐藏中间项", hidden: true },
      { kind: "separator", key: "s4" },
      { key: "delete", label: "删除", danger: true },
      { kind: "separator", key: "s5" },
    ];

    const res = normalizeActionItems(items);
    assert.deepEqual(
      res.map((x) => x.key),
      ["open", "s2", "delete"],
    );
  });

  it("子菜单所有有效子项被权限隐藏（或仅剩 label/separator）时自动折叠整个 sub，并联动清理多余分割线", () => {
    const items: ActionMenuItem[] = [
      { key: "copy", label: "复制" },
      { kind: "separator", key: "sep-before-sub" },
      {
        kind: "sub",
        key: "empty-sub",
        label: "状态流转",
        children: [
          { kind: "label", key: "lbl", label: "无权切换" },
          { kind: "separator", key: "sub-sep" },
          { key: "done", label: "已完成", hidden: true },
          {
            kind: "sub",
            key: "nested-empty",
            label: "嵌套空菜单",
            children: [{ key: "x", label: "隐藏", hidden: true }],
          },
        ],
      },
      { kind: "separator", key: "sep-after-sub" },
      {
        kind: "sub",
        key: "valid-sub",
        label: "移动到",
        children: [
          { kind: "separator", key: "inner-lead" },
          { key: "folder-a", label: "项目文档" },
          { key: "folder-b", label: "私密空间", hidden: true },
          { kind: "separator", key: "inner-trail" },
        ],
      },
    ];

    const res = normalizeActionItems(items);
    assert.deepEqual(
      res.map((x) => x.key),
      ["copy", "sep-before-sub", "valid-sub"],
    );
    const validSub = res[2];
    assert.equal(validSub.kind, "sub");
    if (validSub.kind === "sub") {
      assert.deepEqual(
        validSub.children.map((c) => c.key),
        ["folder-a"],
      );
    }
  });

  it("全部隐藏或仅含分割线时返回空数组", () => {
    const items: ActionMenuItem[] = [
      { kind: "separator", key: "s1" },
      { key: "a", label: "A", hidden: true },
      { kind: "separator", key: "s2" },
    ];
    assert.deepEqual(normalizeActionItems(items), []);
  });
});

describe("ActionMenu：toSheetActions 手机 ActionSheet 映射一致性", () => {
  it("映射 sheetHeader、跳过 sheetVisible:false / disabled / separator / label，并展开子菜单（跳过当前 checked 项）", () => {
    const calls: string[] = [];
    let closed = 0;

    const items: ActionMenuItem[] = [
      {
        kind: "custom",
        key: "reactions",
        sheetHeader: true,
        render: (close) =>
          createElement(
            "button",
            {
              onClick: () => {
                calls.push("react");
                close();
              },
            },
            "👍",
          ),
      },
      { kind: "separator", key: "sep-1" },
      { kind: "label", key: "lbl", label: "操作" },
      {
        key: "copy-sel",
        label: "复制选中文字",
        sheetVisible: false,
        onSelect: () => calls.push("copy-sel"),
      },
      {
        key: "reply",
        label: "引用回复",
        onSelect: () => calls.push("reply"),
      },
      {
        key: "edit-expired",
        label: "编辑消息",
        disabled: true,
        onSelect: () => calls.push("edit"),
      },
      {
        kind: "sub",
        key: "priority",
        label: "优先级",
        children: [
          { key: "p-high", label: "高", checked: true, onSelect: () => calls.push("high") },
          { key: "p-low", label: "低", checked: false, onSelect: () => calls.push("low") },
          { key: "p-hidden", label: "隐藏", hidden: true, onSelect: () => calls.push("hidden") },
        ],
      },
      {
        kind: "sub",
        key: "desktop-only-sub",
        label: "仅桌面子菜单",
        sheetVisible: false,
        children: [{ key: "d1", label: "项1", onSelect: () => calls.push("d1") }],
      },
      {
        key: "recall",
        label: "撤回消息",
        danger: true,
        onSelect: () => calls.push("recall"),
      },
    ];

    const { actions, header } = toSheetActions(items, () => {
      closed += 1;
    });

    assert.ok(header !== undefined, "sheetHeader 应映射为 ActionSheet header");
    assert.deepEqual(
      actions.map((a) => ({ label: a.label, danger: Boolean(a.danger) })),
      [
        { label: "引用回复", danger: false },
        { label: "优先级：低", danger: false },
        { label: "撤回消息", danger: true },
      ],
    );

    actions[0].onSelect();
    actions[1].onSelect();
    actions[2].onSelect();
    assert.deepEqual(calls, ["reply", "low", "recall"]);
    assert.equal(closed, 0);
  });
});
