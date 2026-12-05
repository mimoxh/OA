import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeActionItems, type ActionMenuItem } from "@/components/ui/action-menu";
import { shouldBypassContextMenu } from "@/components/ui/context-menu";
import {
  buildDocNodeMenuItems,
  buildSpaceContextMenuItems,
  buildTrashRowMenuItems,
} from "@/components/docs/doc-menu-helpers";
import {
  buildMoveTargetGroups,
  collectSelfAndDescendantIds,
  isSameMoveLocation,
  type MoveTargetDoc,
  type MoveTargetSpace,
} from "@/components/docs/move-doc-helpers";
import {
  buildCalendarDayMenuItems,
  buildColumnMenuItems,
  buildDatabaseRowMenuItems,
  buildViewTabMenuItems,
  canClearDatabaseCell,
  cloneDatabaseView,
  resolveDatabaseRowTargets,
} from "@/components/docs/database/db-menu-helpers";
import {
  bringElementToFront,
  buildWhiteboardCanvasMenuItems,
  buildWhiteboardElementMenuItems,
  sendElementToBack,
} from "@/components/docs/whiteboard/whiteboard-menu-helpers";
import {
  buildEditorEmbedMenuItems,
  buildEditorTableMenuItems,
  classifyEditorContextTarget,
  EDITOR_TABLE_COMMANDS,
  type ElementLike,
} from "@/components/docs/editor/editor-menu-helpers";
import type { DatabaseRow, DatabaseView, PropertyDefinition } from "@/lib/docs/database/types";
import type { WhiteboardElement } from "@/lib/docs/whiteboard/content";

const noop = () => {};

function itemKeys(items: ActionMenuItem[]): string[] {
  return normalizeActionItems(items)
    .filter((i): i is Extract<ActionMenuItem, { key: string }> => i.kind !== "separator" && i.kind !== "label")
    .map((i) => i.key);
}

function findItem(items: ActionMenuItem[], key: string) {
  return normalizeActionItems(items).find((i) => i.key === key);
}

/** 构造用于纯函数测试的轻量 DOM 链（无需 jsdom） */
function makeMockEl(selectors: string[], parent?: MockEl): MockEl {
  const el: MockEl = {
    selectors,
    parent,
    matches(sel: string) {
      return sel
        .split(",")
        .map((s) => s.trim())
        .some((s) => selectors.includes(s));
    },
    closest(sel: string): MockEl | null {
      let cur: MockEl | undefined = el;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    contains(other: MockEl | null): boolean {
      let cur: MockEl | undefined = other ?? undefined;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parent;
      }
      return false;
    },
  };
  return el;
}

type MockEl = ElementLike & {
  selectors: string[];
  parent?: MockEl;
  matches(sel: string): boolean;
  closest(sel: string): MockEl | null;
  contains(other: MockEl | null): boolean;
};

describe("共享动作菜单归一化与右键守卫", () => {
  it("normalizeActionItems 自动去除首尾分隔线、重复分隔线、隐藏项与空子菜单", () => {
    const res = normalizeActionItems([
      { kind: "separator", key: "lead" },
      { key: "hidden-1", label: "隐藏", hidden: true },
      { key: "a", label: "A", onSelect: noop },
      { kind: "separator", key: "s1" },
      { kind: "separator", key: "s2" },
      { kind: "sub", key: "empty-sub", label: "空子菜单", children: [{ key: "x", label: "X", hidden: true }] },
      { key: "b", label: "B", onSelect: noop },
      { kind: "separator", key: "tail" },
    ]);
    assert.deepEqual(
      res.map((i) => i.key),
      ["a", "s1", "b"],
    );
  });

  it("shouldBypassContextMenu 放行 Shift+右键、输入框与 .ProseMirror，允许非编辑岛内自定义菜单", () => {
    assert.equal(shouldBypassContextMenu({ shiftKey: true, target: null }), true);
    assert.equal(shouldBypassContextMenu({ shiftKey: false, target: null }, { disabled: true }), true);

    const inputEl = makeMockEl(["input"]);
    assert.equal(shouldBypassContextMenu({ target: inputEl as unknown as EventTarget }), true);
    assert.equal(
      shouldBypassContextMenu({ target: inputEl as unknown as EventTarget }, { allowInsideEditable: true }),
      false,
    );

    const proseMirror = makeMockEl([".ProseMirror"]);
    const paragraph = makeMockEl(["p"], proseMirror);
    assert.equal(shouldBypassContextMenu({ target: paragraph as unknown as EventTarget }), true);

    const embedIsland = makeMockEl(['[contenteditable="false"]', '[data-type="database-view"]'], proseMirror);
    const embedCell = makeMockEl(["td"], embedIsland);
    assert.equal(shouldBypassContextMenu({ target: embedCell as unknown as EventTarget }), false);
  });
});

describe("云文档目录树与回收站右键菜单权限显隐", () => {
  it("空间节点按 canEdit 控制新建与上传导入项显隐", () => {
    const editableItems = buildSpaceContextMenuItems(
      { id: "sp1", name: "研发空间", icon: "🚀", canEdit: true },
      {
        onNewPage: noop,
        onNewDatabase: noop,
        onNewWhiteboard: noop,
        onUpload: noop,
        onImport: noop,
        onExportSpace: noop,
        onCopyLink: noop,
      },
    );
    assert.deepEqual(itemKeys(editableItems), [
      "new-page",
      "new-database",
      "new-whiteboard",
      "upload",
      "import",
      "graph",
      "export-space",
      "copy-link",
      "settings",
    ]);

    const readOnlyItems = buildSpaceContextMenuItems(
      { id: "sp2", name: "只读空间", icon: "📖", canEdit: false },
      {
        onNewPage: noop,
        onNewDatabase: noop,
        onNewWhiteboard: noop,
        onUpload: noop,
        onImport: noop,
        onExportSpace: noop,
        onCopyLink: noop,
      },
    );
    assert.deepEqual(itemKeys(readOnlyItems), ["graph", "export-space", "copy-link", "settings"]);
  });

  it("文档节点按 kind（page/database/whiteboard/file）与 canEdit 精准控制菜单项", () => {
    const handlers = {
      onOpenNewTab: noop,
      onRename: noop,
      onFavorite: noop,
      onCopyLink: noop,
      onShare: noop,
      onNewPage: noop,
      onNewDatabase: noop,
      onNewWhiteboard: noop,
      onUpload: noop,
      onImport: noop,
      onDuplicate: noop,
      onMove: noop,
      onExportMarkdown: noop,
      onDownloadFile: noop,
      onTrash: noop,
    };

    const pageEditable = buildDocNodeMenuItems({ id: "d1", kind: "page" }, { canEdit: true, favorite: false, mode: "tree" }, handlers);
    assert.deepEqual(itemKeys(pageEditable), [
      "open-tab",
      "rename",
      "favorite",
      "copy-link",
      "share",
      "new-page",
      "new-database",
      "new-whiteboard",
      "upload",
      "import",
      "duplicate",
      "move",
      "export-md",
      "trash",
    ]);
    const favItem = findItem(pageEditable, "favorite");
    assert.equal(favItem && "label" in favItem ? favItem.label : null, "添加到收藏");

    const pageReadOnly = buildDocNodeMenuItems({ id: "d1", kind: "page" }, { canEdit: false, favorite: true, mode: "tree" }, handlers);
    assert.deepEqual(itemKeys(pageReadOnly), ["open-tab", "favorite", "copy-link", "share", "export-md"]);
    const unfavItem = findItem(pageReadOnly, "favorite");
    assert.equal(unfavItem && "label" in unfavItem ? unfavItem.label : null, "取消收藏");

    const dbEditable = buildDocNodeMenuItems({ id: "d2", kind: "database" }, { canEdit: true, favorite: false, mode: "tree" }, handlers);
    assert.deepEqual(itemKeys(dbEditable), ["open-tab", "rename", "favorite", "copy-link", "share", "move", "trash"]);

    const wbEditable = buildDocNodeMenuItems({ id: "d3", kind: "whiteboard" }, { canEdit: true, favorite: false, mode: "tree" }, handlers);
    assert.deepEqual(itemKeys(wbEditable), ["open-tab", "rename", "favorite", "copy-link", "share", "move", "trash"]);

    const fileEditable = buildDocNodeMenuItems({ id: "d4", kind: "file" }, { canEdit: true, favorite: false, mode: "tree" }, handlers);
    assert.deepEqual(itemKeys(fileEditable), ["open-tab", "rename", "favorite", "copy-link", "share", "move", "download-file", "trash"]);

    const cardPage = buildDocNodeMenuItems({ id: "d1", kind: "page" }, { canEdit: true, favorite: false, mode: "card" }, handlers);
    assert.ok(!itemKeys(cardPage).includes("rename"));
    assert.ok(!itemKeys(cardPage).includes("new-page"));
    assert.ok(itemKeys(cardPage).includes("duplicate"));
    assert.ok(itemKeys(cardPage).includes("move"));
  });

  it("回收站文档行按 canEdit 与 canPurge 控制恢复与彻底删除显隐", () => {
    assert.deepEqual(itemKeys(buildTrashRowMenuItems({ canEdit: false, canPurge: true }, { onRestore: noop, onPurge: noop })), []);
    assert.deepEqual(
      itemKeys(buildTrashRowMenuItems({ canEdit: true, canPurge: false }, { onRestore: noop, onPurge: noop })),
      ["restore"],
    );
    const full = buildTrashRowMenuItems({ canEdit: true, canPurge: true }, { onRestore: noop, onPurge: noop });
    assert.deepEqual(itemKeys(full), ["restore", "purge"]);
    const purgeItem = findItem(full, "purge");
    assert.equal(purgeItem && "danger" in purgeItem ? purgeItem.danger : false, true);
  });
});

describe("「移动到…」防自环树过滤逻辑", () => {
  const spaces: MoveTargetSpace[] = [
    { id: "sp-edit", name: "产品空间", icon: "📦", canEdit: true },
    { id: "sp-readonly", name: "只读公告", icon: "📢", canEdit: false },
    { id: "sp-other", name: "技术空间", icon: "⚙️", canEdit: true },
  ];

  const docs: MoveTargetDoc[] = [
    { id: "p-root", title: "总览", icon: "📄", parentId: null, spaceId: "sp-edit", kind: "page" },
    { id: "p-child", title: "子页面", icon: "📄", parentId: "p-root", spaceId: "sp-edit", kind: "page" },
    { id: "p-grandchild", title: "孙页面", icon: "📄", parentId: "p-child", spaceId: "sp-edit", kind: "page" },
    { id: "p-sibling", title: "同级页面", icon: "📄", parentId: null, spaceId: "sp-edit", kind: "page" },
    { id: "db-1", title: "需求表", icon: "🗃️", parentId: null, spaceId: "sp-edit", kind: "database" },
    { id: "wb-1", title: "架构白板", icon: "🎨", parentId: null, spaceId: "sp-edit", kind: "whiteboard" },
    { id: "file-1", title: "规范.pdf", icon: "📎", parentId: null, spaceId: "sp-edit", kind: "file" },
    { id: "ro-page", title: "只读页", icon: "📄", parentId: null, spaceId: "sp-readonly", kind: "page" },
    { id: "tech-page", title: "研发手册", icon: "📘", parentId: null, spaceId: "sp-other", kind: "page" },
  ];

  it("collectSelfAndDescendantIds 排除自身与所有后代且防环", () => {
    const excluded = collectSelfAndDescendantIds("p-root", docs);
    assert.deepEqual([...excluded].sort(), ["p-child", "p-grandchild", "p-root"]);

    // 人为构造环路也不会死循环
    const cyclic = [
      { id: "a", parentId: "b" },
      { id: "b", parentId: "a" },
    ];
    assert.deepEqual([...collectSelfAndDescendantIds("a", cyclic)].sort(), ["a", "b"]);
  });

  it("buildMoveTargetGroups 仅保留可写空间、排除自身后代及非 page 容器", () => {
    const groups = buildMoveTargetGroups("p-root", spaces, docs);
    assert.deepEqual(
      groups.map((g) => g.space.id),
      ["sp-edit", "sp-other"],
    );
    assert.deepEqual(
      groups[0].pages.map((p) => p.id),
      ["p-sibling"],
    );
    assert.deepEqual(
      groups[1].pages.map((p) => p.id),
      ["tech-page"],
    );
  });

  it("支持按关键字搜索目标空间或父页面，并正确判断原位置未变化", () => {
    const filtered = buildMoveTargetGroups("p-sibling", spaces, docs, "孙页面");
    assert.equal(filtered.length, 1);
    assert.deepEqual(
      filtered[0].pages.map((p) => ({ id: p.id, depth: p.depth })),
      [{ id: "p-grandchild", depth: 2 }],
    );

    assert.equal(isSameMoveLocation(docs[1], "sp-edit", "p-root"), true);
    assert.equal(isSameMoveLocation(docs[1], "sp-edit", null), false);
    assert.equal(isSameMoveLocation(docs[1], "sp-other", "p-root"), false);
  });
});

describe("多维表格视图标签、表头列、单元格与多选行右键菜单", () => {
  const titleProp: PropertyDefinition = { id: "p_title", name: "名称", type: "title" };
  const textProp: PropertyDefinition = { id: "p_text", name: "备注", type: "text" };
  const statusProp: PropertyDefinition = {
    id: "p_status",
    name: "状态",
    type: "select",
    options: [
      { id: "o_todo", name: "待开始", color: "gray" },
      { id: "o_done", name: "已完成", color: "green" },
    ],
  };
  const formulaProp: PropertyDefinition = {
    id: "p_formula",
    name: "总价",
    type: "formula",
    formula: { expression: "1 + 1", resultType: "number" },
  };
  const rollupProp: PropertyDefinition = {
    id: "p_rollup",
    name: "汇总",
    type: "rollup",
    rollup: { relationPropertyId: "p_rel", targetPropertyId: "p_num", fn: "count", resultType: "number" },
  };
  const createdProp: PropertyDefinition = { id: "p_created", name: "创建时间", type: "created_time" };
  const relationProp: PropertyDefinition = {
    id: "p_rel",
    name: "关联项目",
    type: "relation",
    relation: { databaseId: "db_target", pairedPropertyId: "p_back", owner: true },
  };

  const sampleRow: DatabaseRow = {
    id: "r1",
    title: "任务 A",
    icon: null,
    cover: null,
    sortOrder: 0,
    properties: { p_text: "内容", p_status: "o_todo" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("视图标签右键复制视图深拷贝配置且单视图时隐藏删除项", () => {
    const view: DatabaseView = {
      id: "v1",
      name: "全部记录",
      type: "table",
      filters: [{ propertyId: "p_status", operator: "equals", value: "o_todo" }],
      sorts: [{ propertyId: "p_title", direction: "asc" }],
      hiddenPropertyIds: ["p_text"],
      propertyOrder: ["p_status", "p_text"],
      widths: { p_title: 260 },
    };
    const cloned = cloneDatabaseView(view, "v2");
    assert.equal(cloned.id, "v2");
    assert.equal(cloned.name, "全部记录（副本）");
    cloned.sorts.push({ propertyId: "p_text", direction: "desc" });
    assert.equal(view.sorts.length, 1);

    assert.deepEqual(
      itemKeys(buildViewTabMenuItems({ canWrite: true, totalViews: 1 }, { onRename: noop, onDuplicate: noop, onDelete: noop })),
      ["rename-view", "duplicate-view"],
    );
    assert.deepEqual(
      itemKeys(buildViewTabMenuItems({ canWrite: true, totalViews: 2 }, { onRename: noop, onDuplicate: noop, onDelete: noop })),
      ["rename-view", "duplicate-view", "delete-view"],
    );
    assert.deepEqual(
      itemKeys(buildViewTabMenuItems({ canWrite: false, totalViews: 2 }, { onRename: noop, onDuplicate: noop, onDelete: noop })),
      [],
    );
  });

  it("表头列菜单在只读态仅提供「复制列名」，标题列不提供隐藏/删除", () => {
    const ro = buildColumnMenuItems(textProp, { canWrite: false }, { onCopyName: noop });
    assert.deepEqual(itemKeys(ro), ["copy-col-name"]);

    const titleCol = buildColumnMenuItems(titleProp, { canWrite: true }, { onCopyName: noop, onEdit: noop, onSortAsc: noop, onSortDesc: noop, onFilter: noop, onHide: noop, onDelete: noop });
    assert.deepEqual(itemKeys(titleCol), ["edit-prop", "sort-asc", "sort-desc", "filter-col", "copy-col-name"]);

    const normalCol = buildColumnMenuItems(textProp, { canWrite: true }, { onCopyName: noop, onEdit: noop, onSortAsc: noop, onSortDesc: noop, onFilter: noop, onHide: noop, onDelete: noop });
    assert.deepEqual(itemKeys(normalCol), [
      "edit-prop",
      "sort-asc",
      "sort-desc",
      "filter-col",
      "copy-col-name",
      "hide-col",
      "delete-prop",
    ]);
  });

  it("计算列、标题列、系统只读列、关联列及无写权限时不可清空单元格", () => {
    assert.equal(canClearDatabaseCell(true, textProp), true);
    assert.equal(canClearDatabaseCell(true, statusProp), true);
    assert.equal(canClearDatabaseCell(false, textProp), false);
    assert.equal(canClearDatabaseCell(true, titleProp), false);
    assert.equal(canClearDatabaseCell(true, formulaProp), false);
    assert.equal(canClearDatabaseCell(true, rollupProp), false);
    assert.equal(canClearDatabaseCell(true, createdProp), false);
    assert.equal(canClearDatabaseCell(true, relationProp), false);
  });

  it("多选行动态显示「复制已选 N 行 / 删除已选 N 行」，未包含本行时回退为单行", () => {
    assert.deepEqual(resolveDatabaseRowTargets("r1", new Set(["r1", "r2", "r3"])), {
      targetIds: ["r1", "r2", "r3"],
      isBulk: true,
      count: 3,
    });
    assert.deepEqual(resolveDatabaseRowTargets("r9", new Set(["r1", "r2", "r3"])), {
      targetIds: ["r9"],
      isBulk: false,
      count: 1,
    });

    const bulkMenu = buildDatabaseRowMenuItems(
      {
        row: sampleRow,
        canWrite: true,
        selectedIds: new Set(["r1", "r2", "r3"]),
        cell: { col: formulaProp, formattedText: "2" },
      },
      {
        onOpenDrawer: noop,
        onOpenNewTab: noop,
        onCopyLink: noop,
        onCopyCellText: noop,
        onClearCell: noop,
        onDuplicateRows: noop,
        onCreateBelow: noop,
        onDeleteRows: noop,
      },
    );
    assert.ok(!itemKeys(bulkMenu).includes("clear-cell"), "公式列不能显示清空单元格值");
    const dup = findItem(bulkMenu, "duplicate-row");
    const del = findItem(bulkMenu, "delete-row");
    assert.equal(dup && "label" in dup ? dup.label : null, "复制已选 3 行");
    assert.equal(del && "label" in del ? del.label : null, "删除已选 3 行");

    const singleEditableCell = buildDatabaseRowMenuItems(
      {
        row: sampleRow,
        canWrite: true,
        selectedIds: new Set(["r1"]),
        cell: { col: textProp, formattedText: "内容" },
      },
      {
        onOpenDrawer: noop,
        onOpenNewTab: noop,
        onCopyLink: noop,
        onCopyCellText: noop,
        onClearCell: noop,
        onDuplicateRows: noop,
        onCreateBelow: noop,
        onDeleteRows: noop,
      },
    );
    assert.ok(itemKeys(singleEditableCell).includes("clear-cell"));
    assert.equal(findItem(singleEditableCell, "duplicate-row")?.kind, undefined);
    const singleDup = findItem(singleEditableCell, "duplicate-row");
    const singleDel = findItem(singleEditableCell, "delete-row");
    assert.equal(singleDup && "label" in singleDup ? singleDup.label : null, "复制此行");
    assert.equal(singleDel && "label" in singleDel ? singleDel.label : null, "移入回收站");
  });

  it("看板卡片子菜单标记当前分组 checked=true，日历空白格仅可写日期字段显示新建", () => {
    const boardMenu = buildDatabaseRowMenuItems(
      {
        row: sampleRow,
        canWrite: true,
        boardGroups: {
          currentKey: "o_todo",
          options: [
            { key: "o_todo", label: "待开始" },
            { key: "o_done", label: "已完成" },
          ],
        },
      },
      {
        onOpenDrawer: noop,
        onOpenNewTab: noop,
        onCopyLink: noop,
        onMoveToGroup: noop,
        onDuplicateRows: noop,
        onDeleteRows: noop,
      },
    );
    const sub = findItem(boardMenu, "move-group");
    assert.equal(sub?.kind, "sub");
    if (sub?.kind === "sub") {
      assert.deepEqual(
        sub.children.map((c) => (c.kind === undefined ? { key: c.key, checked: c.checked } : null)),
        [
          { key: "group:o_todo", checked: true },
          { key: "group:o_done", checked: false },
        ],
      );
    }

    assert.deepEqual(
      itemKeys(buildCalendarDayMenuItems("2026-12-05", { canCreateOnDay: true }, { onCreateOnDay: noop })),
      ["create-on-day"],
    );
    assert.deepEqual(
      itemKeys(buildCalendarDayMenuItems("2026-12-05", { canCreateOnDay: false }, { onCreateOnDay: noop })),
      [],
    );
  });
});

describe("白板层级排序纯函数与桌面右键菜单", () => {
  const items: WhiteboardElement[] = [
    { id: "e1", type: "rectangle", x: 0, y: 0, width: 100, height: 80, text: "A", color: "blue" },
    { id: "e2", type: "note", x: 20, y: 20, width: 120, height: 100, text: "B", color: "yellow" },
    { id: "e3", type: "page", x: 40, y: 40, width: 200, height: 60, documentId: "doc_1" },
  ];

  it("bringElementToFront / sendElementToBack 不修改原数组且正确重排层级", () => {
    const front = bringElementToFront(items, "e1");
    assert.deepEqual(
      front.map((e) => e.id),
      ["e2", "e3", "e1"],
    );
    assert.deepEqual(
      items.map((e) => e.id),
      ["e1", "e2", "e3"],
    );

    const back = sendElementToBack(items, "e3");
    assert.deepEqual(
      back.map((e) => e.id),
      ["e3", "e1", "e2"],
    );

    // 边界：已在顶层 / 已在底层 / 不存在 ID
    assert.deepEqual(
      bringElementToFront(items, "e3").map((e) => e.id),
      ["e1", "e2", "e3"],
    );
    assert.deepEqual(
      sendElementToBack(items, "e1").map((e) => e.id),
      ["e1", "e2", "e3"],
    );
    assert.deepEqual(
      bringElementToFront(items, "missing").map((e) => e.id),
      ["e1", "e2", "e3"],
    );
  });

  it("白板元素菜单按类型与只读态显隐，空白画布提供适合画布/添加卡片/导出 PNG", () => {
    const pageMenu = buildWhiteboardElementMenuItems(
      items[2],
      { readOnly: false, hasLinkedDoc: true, isAtTop: true, isAtBottom: false },
      { onOpenDoc: noop, onEditText: noop, onDuplicate: noop, onBringToFront: noop, onSendToBack: noop, onDelete: noop },
    );
    assert.deepEqual(itemKeys(pageMenu), ["open-doc", "duplicate", "bring-to-front", "send-to-back", "delete"]);
    const topBtn = findItem(pageMenu, "bring-to-front");
    assert.equal(topBtn && "disabled" in topBtn ? topBtn.disabled : false, true);

    const noteReadOnly = buildWhiteboardElementMenuItems(
      items[1],
      { readOnly: true, hasLinkedDoc: false, isAtTop: false, isAtBottom: false },
      { onOpenDoc: noop, onEditText: noop, onDuplicate: noop, onBringToFront: noop, onSendToBack: noop, onDelete: noop },
    );
    assert.deepEqual(itemKeys(noteReadOnly), []);

    const canvasWritable = buildWhiteboardCanvasMenuItems(
      { readOnly: false, canExportPng: true },
      { onFitView: noop, onAddPage: noop, onExportPng: noop },
    );
    assert.deepEqual(itemKeys(canvasWritable), ["fit-view", "add-page", "export-png"]);

    const canvasReadOnly = buildWhiteboardCanvasMenuItems(
      { readOnly: true, canExportPng: true },
      { onFitView: noop, onAddPage: noop, onExportPng: noop },
    );
    assert.deepEqual(itemKeys(canvasReadOnly), ["fit-view", "export-png"]);
  });
});

describe("协同编辑器定向节点判定（铁律：普通段落与非空选区 100% 放行原生菜单）", () => {
  it("普通文本段落、任意选区、Shift+右键、只读态一律返回 null 放行原生菜单", () => {
    const prose = makeMockEl([".ProseMirror"]);
    const p = makeMockEl(["p"], prose);
    const td = makeMockEl(["td"], prose);

    assert.equal(classifyEditorContextTarget({ editable: true, hasTextSelection: false, target: p }), null);
    assert.equal(classifyEditorContextTarget({ editable: true, hasTextSelection: true, target: td }), null);
    assert.equal(classifyEditorContextTarget({ editable: true, shiftKey: true, hasTextSelection: false, target: td }), null);
    assert.equal(classifyEditorContextTarget({ editable: false, hasTextSelection: false, target: td }), null);
  });

  it("可写且无选区时精准识别表格单元格、附件卡、内嵌多维表格与内嵌白板", () => {
    const prose = makeMockEl([".ProseMirror"]);
    const td = makeMockEl(["td"], prose);
    const spanInTd = makeMockEl(["span"], td);
    assert.equal(classifyEditorContextTarget({ editable: true, hasTextSelection: false, target: spanInTd }), "table-cell");

    const fileAtt = makeMockEl(["[data-file-attachment]", '[data-type="file-attachment"]'], prose);
    assert.equal(classifyEditorContextTarget({ editable: true, hasTextSelection: false, target: fileAtt }), "file-attachment");

    // 内嵌多维表格里的 <td> 不应被误判为编辑器自身表格单元格
    const dbEmbed = makeMockEl(['[data-type="database-view"]', '[contenteditable="false"]'], prose);
    const dbTd = makeMockEl(["td"], dbEmbed);
    assert.equal(classifyEditorContextTarget({ editable: true, hasTextSelection: false, target: dbTd }), "database-view");

    const wbEmbed = makeMockEl(['[data-type="whiteboard-view"]', '[contenteditable="false"]'], prose);
    assert.equal(classifyEditorContextTarget({ editable: true, hasTextSelection: false, target: wbEmbed }), "whiteboard-view");
  });

  it("表格右键菜单与 TableToolbar 同源，嵌入块菜单按 editable 控制删除项", () => {
    const tableMenu = buildEditorTableMenuItems(noop);
    assert.deepEqual(
      itemKeys(tableMenu),
      EDITOR_TABLE_COMMANDS.map((c) => c.key),
    );
    const delTable = findItem(tableMenu, "deleteTable");
    assert.equal(delTable && "danger" in delTable ? delTable.danger : false, true);

    const embedWritable = buildEditorEmbedMenuItems(
      { kind: "file-attachment", editable: true },
      { onOpenPrimary: noop, onCopyLink: noop, onDelete: noop },
    );
    assert.deepEqual(itemKeys(embedWritable), ["open-primary", "copy-link", "delete-embed"]);

    const embedReadOnly = buildEditorEmbedMenuItems(
      { kind: "database-view", editable: false },
      { onOpenPrimary: noop, onCopyLink: noop, onDelete: noop },
    );
    assert.deepEqual(itemKeys(embedReadOnly), ["open-primary", "copy-link"]);
  });
});
