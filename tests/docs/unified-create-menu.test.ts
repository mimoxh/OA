import "./setup-db";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import {
  buildCreateDocMenuItems,
  CREATE_DOC_ITEM_META,
  CREATE_MENU_HOVER_CLOSE_MS,
  CREATE_MENU_HOVER_OPEN_MS,
  isMousePointer,
  normalizeCreateTarget,
  reduceCreateMenuState,
  type CreateDocActionKey,
  type CreateDocTargetPayload,
} from "@/components/docs/create-doc-menu-helpers";
import { db } from "@/lib/db";
import type { DocUser } from "@/lib/docs/access";
import { createDatabaseRecord, DatabaseError } from "@/lib/docs/database/server";
import * as docService from "@/lib/docs/service";

// ── 真实 /api/docs/import 路由测试桩：只替换登录态与 next/cache ──
let routeUser: DocUser | null = null;
const dalFile = require.resolve("@/lib/auth/dal");
require.cache[dalFile] = {
  id: dalFile,
  filename: dalFile,
  loaded: true,
  exports: {
    getCurrentUser: async () => routeUser,
    isAppEnabled: async () => true,
  },
} as NodeJS.Module;

const nextCacheFile = require.resolve("next/cache");
require.cache[nextCacheFile] = {
  id: nextCacheFile,
  filename: nextCacheFile,
  loaded: true,
  exports: {
    revalidatePath: () => {},
  },
} as NodeJS.Module;

function itemKeys(items: ActionMenuItem[]): string[] {
  return normalizeActionItems(items)
    .filter((i): i is Extract<ActionMenuItem, { key: string }> => i.kind !== "separator" && i.kind !== "label")
    .map((i) => i.key);
}

describe("CreateDocMenu 菜单项构建与权限/上下文透传", () => {
  it("空间根目录与子页面均输出 2A 统一菜单结构并准确透传 spaceId / parentId", () => {
    const calls: { action: string; target: CreateDocTargetPayload }[] = [];
    const handlers = {
      onNewPage: (target: CreateDocTargetPayload) => calls.push({ action: "page", target }),
      onNewDatabase: (target: CreateDocTargetPayload) => calls.push({ action: "database", target }),
      onNewWhiteboard: (target: CreateDocTargetPayload) => calls.push({ action: "whiteboard", target }),
      onUpload: (target: CreateDocTargetPayload) => calls.push({ action: "upload", target }),
      onImport: (target: CreateDocTargetPayload) => calls.push({ action: "import", target }),
    };

    const rootItems = buildCreateDocMenuItems({ spaceId: "sp_1" }, handlers);
    assert.deepEqual(
      normalizeActionItems(rootItems).map((i) => (i.kind === "separator" ? `sep:${i.key}` : i.key)),
      ["new-page", "new-database", "new-whiteboard", "sep:sep-import", "upload", "import"],
    );

    for (const item of rootItems) {
      if (item.kind === undefined) item.onSelect?.();
    }
    assert.deepEqual(calls, [
      { action: "page", target: { spaceId: "sp_1", parentId: null } },
      { action: "database", target: { spaceId: "sp_1", parentId: null } },
      { action: "whiteboard", target: { spaceId: "sp_1", parentId: null } },
      { action: "upload", target: { spaceId: "sp_1", parentId: null } },
      { action: "import", target: { spaceId: "sp_1", parentId: null } },
    ]);

    calls.length = 0;
    const childItems = buildCreateDocMenuItems({ spaceId: "sp_1", parentId: "doc_parent" }, handlers);
    assert.deepEqual(itemKeys(childItems), ["new-page", "new-database", "new-whiteboard", "upload", "import"]);
    for (const item of childItems) {
      if (item.kind === undefined) item.onSelect?.();
    }
    assert.deepEqual(calls, [
      { action: "page", target: { spaceId: "sp_1", parentId: "doc_parent" } },
      { action: "database", target: { spaceId: "sp_1", parentId: "doc_parent" } },
      { action: "whiteboard", target: { spaceId: "sp_1", parentId: "doc_parent" } },
      { action: "upload", target: { spaceId: "sp_1", parentId: "doc_parent" } },
      { action: "import", target: { spaceId: "sp_1", parentId: "doc_parent" } },
    ]);
  });

  it("只读空间（canEdit=false）严格隐藏所有新建与导入项，busy 态禁用防重入", () => {
    const noop = () => {};
    const handlers = {
      onNewPage: noop,
      onNewDatabase: noop,
      onNewWhiteboard: noop,
      onUpload: noop,
      onImport: noop,
    };

    assert.deepEqual(buildCreateDocMenuItems({ spaceId: "sp_ro", canEdit: false }, handlers), []);
    assert.deepEqual(buildCreateDocMenuItems({ spaceId: "sp_ro", parentId: "doc_1", canEdit: false }, handlers), []);

    const busyItems = buildCreateDocMenuItems({ spaceId: "sp_1", busy: true }, handlers);
    const leafItems = busyItems.filter((i): i is Extract<ActionMenuItem, { kind?: "item" }> => i.kind === undefined);
    assert.equal(leafItems.length, 5);
    assert.ok(leafItems.every((i) => i.disabled === true));

    // 手机 ActionSheet 映射：正常态 5 项，busy 态自动过滤禁用项
    const activeItems = buildCreateDocMenuItems({ spaceId: "sp_1", parentId: "doc_1" }, handlers);
    const sheet = toSheetActions(
      activeItems.map((item) => {
        if (item.kind !== undefined && item.kind !== "item") return item;
        const meta = CREATE_DOC_ITEM_META[item.key as CreateDocActionKey];
        return meta ? { ...item, label: meta.sheetLabel } : item;
      }),
    );
    assert.deepEqual(
      sheet.actions.map((a) => ({ key: a.key, label: a.label })),
      [
        { key: "new-page", label: "新建页面" },
        { key: "new-database", label: "多维表格" },
        { key: "new-whiteboard", label: "新建白板" },
        { key: "upload", label: "上传文件" },
        { key: "import", label: "导入文档" },
      ],
    );
    assert.equal(toSheetActions(busyItems).actions.length, 0);
  });

  it("normalizeCreateTarget 归一化 undefined / null parentId", () => {
    assert.deepEqual(normalizeCreateTarget({ spaceId: "s1" }), { spaceId: "s1", parentId: null });
    assert.deepEqual(normalizeCreateTarget({ spaceId: "s1", parentId: undefined }), { spaceId: "s1", parentId: null });
    assert.deepEqual(normalizeCreateTarget({ spaceId: "s1", parentId: "p1" }), { spaceId: "s1", parentId: "p1" });
  });
});

describe("CreateDocMenu 悬停预览 + 左键点击固定展开状态机（1A）", () => {
  it("时间常量与指针守卫：100ms 悬停展开、180ms 移出缓冲，仅 mouse 触发悬停", () => {
    assert.equal(CREATE_MENU_HOVER_OPEN_MS, 100);
    assert.equal(CREATE_MENU_HOVER_CLOSE_MS, 180);
    assert.equal(isMousePointer("mouse"), true);
    assert.equal(isMousePointer("touch"), false);
    assert.equal(isMousePointer("pen"), false);
    assert.equal(isMousePointer(null), false);
    assert.equal(isMousePointer(undefined), false);
  });

  it("悬停展开后左键点击保持展开升级为 pinned（绝不闪关），离开后不意外收起", () => {
    // 1. 鼠标悬停 100ms 打开为 hover 态
    let state = reduceCreateMenuState("closed", "hover_open_timer");
    assert.equal(state, "hover");

    // 2. 已因悬停处于打开态时左键点击：保持展开并固定为 pinned，而非瞬间闪关
    state = reduceCreateMenuState(state, "trigger_click");
    assert.equal(state, "pinned");

    // 3. pinned 态下鼠标离开 180ms 到期或再次悬停到期均保持 pinned
    assert.equal(reduceCreateMenuState(state, "hover_close_timer"), "pinned");
    assert.equal(reduceCreateMenuState(state, "hover_open_timer"), "pinned");

    // 4. 点外部或按 Esc 收起
    state = reduceCreateMenuState(state, "dismiss");
    assert.equal(state, "closed");
  });

  it("关闭态直接左键点击只展开菜单（pinned），再次点击或选中后收起；纯悬停离开 180ms 后关闭", () => {
    // 未悬停直接左键点击 -> pinned（弹出选择菜单，不直接盲建文档）
    assert.equal(reduceCreateMenuState("closed", "trigger_click"), "pinned");
    assert.equal(reduceCreateMenuState("pinned", "trigger_click"), "closed");
    assert.equal(reduceCreateMenuState("pinned", "select_item"), "closed");

    // 纯悬停离开缓冲到期 -> closed
    assert.equal(reduceCreateMenuState("hover", "hover_close_timer"), "closed");
    assert.equal(reduceCreateMenuState("hover", "select_item"), "closed");
    assert.equal(reduceCreateMenuState("hover", "dismiss"), "closed");

    // 键盘打开（Enter / Space / ArrowDown）-> pinned
    assert.equal(reduceCreateMenuState("closed", "trigger_keydown_open"), "pinned");
    assert.equal(reduceCreateMenuState("hover", "trigger_keydown_open"), "pinned");
  });
});

describe("子页面创建全类型与 /api/docs/import 非 page 父节点守卫", () => {
  const ctx: {
    editorUser: DocUser;
    viewerUser: DocUser;
    spaceId: string;
    parentPageId: string;
    databaseId: string;
    rowId: string;
    whiteboardId: string;
    fileId: string;
    templateId: string;
  } = {
    editorUser: { id: "", permissions: ["docs:view", "docs:edit"] },
    viewerUser: { id: "", permissions: ["docs:view"] },
    spaceId: "",
    parentPageId: "",
    databaseId: "",
    rowId: "",
    whiteboardId: "",
    fileId: "",
    templateId: "",
  };

  before(async () => {
    const role = await db.role.create({
      data: { name: "文档测试角色", key: "docs_create_test_role", permissions: JSON.stringify(["docs:view", "docs:edit"]) },
      select: { id: true },
    });
    const [editor, viewer] = await Promise.all([
      db.user.create({
        data: { email: "create_menu_editor@oa.test", passwordHash: "x", name: "文档编辑", roleId: role.id },
        select: { id: true },
      }),
      db.user.create({
        data: { email: "create_menu_viewer@oa.test", passwordHash: "x", name: "文档只读", roleId: role.id },
        select: { id: true },
      }),
    ]);
    ctx.editorUser = { id: editor.id, permissions: ["docs:view", "docs:edit"] };
    ctx.viewerUser = { id: viewer.id, permissions: ["docs:view"] };

    const space = await db.space.create({
      data: {
        name: "统一新建测试空间",
        icon: "📁",
        visibility: "PRIVATE",
        createdById: editor.id,
        members: {
          create: [
            { userId: editor.id, role: "owner" },
            { userId: viewer.id, role: "viewer" },
          ],
        },
      },
      select: { id: true },
    });
    ctx.spaceId = space.id;

    const parentPage = await docService.createPage(db, ctx.editorUser, {
      spaceId: space.id,
      title: "父级普通页面",
      content: docService.NEW_DOC_CONTENT,
    });
    ctx.parentPageId = parentPage.id;

    const createdDb = await createDatabaseRecord(ctx.editorUser, { spaceId: space.id, title: "根多维表格" });
    ctx.databaseId = createdDb.id;

    const row = await db.document.create({
      data: {
        spaceId: space.id,
        parentId: createdDb.id,
        kind: "row",
        title: "表格记录行",
        content: docService.NEW_DOC_CONTENT,
        createdById: editor.id,
        updatedById: editor.id,
      },
      select: { id: true },
    });
    ctx.rowId = row.id;

    const createdWb = await docService.createWhiteboard(db, ctx.editorUser, { spaceId: space.id, title: "根白板" });
    ctx.whiteboardId = createdWb.id;

    const fileDoc = await db.document.create({
      data: {
        spaceId: space.id,
        kind: "file",
        title: "设计规范.pdf",
        content: "{}",
        createdById: editor.id,
        updatedById: editor.id,
      },
      select: { id: true },
    });
    ctx.fileId = fileDoc.id;

    const tplDoc = await db.document.create({
      data: {
        spaceId: space.id,
        kind: "page",
        isTemplate: true,
        title: "空间模板",
        content: docService.NEW_DOC_CONTENT,
        createdById: editor.id,
        updatedById: editor.id,
      },
      select: { id: true },
    });
    ctx.templateId = tplDoc.id;
  });

  after(async () => {
    await db.$disconnect();
    if (process.env.ATTACHMENT_DIR) {
      rmSync(process.env.ATTACHMENT_DIR, { recursive: true, force: true });
    }
    const root = path.resolve(__dirname, "../..");
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      rmSync(path.join(root, `prisma/docs-upload-test.db${suffix}`), { force: true });
    }
  });

  it("在普通页面下可成功创建子 page、子 database、子 whiteboard，且 parentId 准确落库", async () => {
    const childPage = await docService.createPage(db, ctx.editorUser, {
      spaceId: ctx.spaceId,
      parentId: ctx.parentPageId,
      title: "子协同页面",
      content: docService.NEW_DOC_CONTENT,
    });
    assert.equal(childPage.kind, "page");
    assert.equal(childPage.parentId, ctx.parentPageId);

    const childDb = await createDatabaseRecord(ctx.editorUser, {
      spaceId: ctx.spaceId,
      parentId: ctx.parentPageId,
      title: "子多维表格",
    });
    const childDbRow = await db.document.findUniqueOrThrow({ where: { id: childDb.id } });
    assert.equal(childDbRow.kind, "database");
    assert.equal(childDbRow.parentId, ctx.parentPageId);

    const childWb = await docService.createWhiteboard(db, ctx.editorUser, {
      spaceId: ctx.spaceId,
      parentId: ctx.parentPageId,
      title: "子白板",
    });
    assert.equal(childWb.kind, "whiteboard");
    assert.equal(childWb.parentId, ctx.parentPageId);
    const childWbRow = await db.document.findUniqueOrThrow({ where: { id: childWb.id } });
    assert.equal(childWbRow.kind, "whiteboard");
    assert.equal(childWbRow.parentId, ctx.parentPageId);
  });

  it("非 page 父节点（database / whiteboard / file / row / template）与只读用户均被严格拒绝", async () => {
    const invalidParents = [
      { id: ctx.databaseId, label: "database" },
      { id: ctx.whiteboardId, label: "whiteboard" },
      { id: ctx.fileId, label: "file" },
      { id: ctx.rowId, label: "row" },
      { id: ctx.templateId, label: "template" },
    ];

    for (const p of invalidParents) {
      await assert.rejects(
        docService.createPage(db, ctx.editorUser, {
          spaceId: ctx.spaceId,
          parentId: p.id,
          title: `非法子页-${p.label}`,
          content: docService.NEW_DOC_CONTENT,
        }),
        docService.DocServiceError,
        `createPage 应拒绝 ${p.label} 作为父节点`,
      );
      await assert.rejects(
        createDatabaseRecord(ctx.editorUser, {
          spaceId: ctx.spaceId,
          parentId: p.id,
          title: `非法子表-${p.label}`,
        }),
        DatabaseError,
        `createDatabaseRecord 应拒绝 ${p.label} 作为父节点`,
      );
      await assert.rejects(
        docService.createWhiteboard(db, ctx.editorUser, {
          spaceId: ctx.spaceId,
          parentId: p.id,
          title: `非法子白板-${p.label}`,
        }),
        docService.DocServiceError,
        `createWhiteboard 应拒绝 ${p.label} 作为父节点`,
      );
    }

    // 只读成员无法创建页面、多维表格或白板
    await assert.rejects(
      docService.createPage(db, ctx.viewerUser, {
        spaceId: ctx.spaceId,
        parentId: ctx.parentPageId,
        title: "越权页",
        content: docService.NEW_DOC_CONTENT,
      }),
      docService.DocServiceError,
    );
    await assert.rejects(
      createDatabaseRecord(ctx.viewerUser, { spaceId: ctx.spaceId, parentId: ctx.parentPageId, title: "越权表" }),
      DatabaseError,
    );
    await assert.rejects(
      docService.createWhiteboard(db, ctx.viewerUser, { spaceId: ctx.spaceId, parentId: ctx.parentPageId, title: "越权白板" }),
      docService.DocServiceError,
    );
  });

  it("POST /api/docs/import 允许导入到空间根与普通页面，并拒绝 database / whiteboard / file / row / template 父节点", async () => {
    const { POST } = await import("@/app/api/docs/import/route");

    const postImport = async (user: DocUser, parentId?: string | null) => {
      routeUser = user;
      const form = new FormData();
      form.set("spaceId", ctx.spaceId);
      if (parentId) form.set("parentId", parentId);
      form.append("files", new File(["# 导入测试\n\n正文内容"], "sample.md", { type: "text/markdown" }));
      const req = new NextRequest("http://oa.test/api/docs/import", {
        method: "POST",
        headers: { origin: "http://oa.test" },
        body: form,
      });
      const res = await POST(req);
      const body = (await res.json()) as { created?: { id: string; parentId: string | null }[]; error?: string };
      return { status: res.status, body };
    };

    // 1. 空间根目录导入成功
    const rootRes = await postImport(ctx.editorUser, null);
    assert.equal(rootRes.status, 200, rootRes.body.error);
    assert.equal(rootRes.body.created?.length, 1);
    assert.equal(rootRes.body.created?.[0].parentId, null);

    // 2. 普通页面下导入成功
    const childRes = await postImport(ctx.editorUser, ctx.parentPageId);
    assert.equal(childRes.status, 200, childRes.body.error);
    assert.equal(childRes.body.created?.length, 1);
    assert.equal(childRes.body.created?.[0].parentId, ctx.parentPageId);

    // 3. database / whiteboard / file / row / template 全部拒绝 400
    const dbRes = await postImport(ctx.editorUser, ctx.databaseId);
    assert.equal(dbRes.status, 400);
    assert.match(dbRes.body.error ?? "", /多维表格下不能导入子页面/);

    const wbRes = await postImport(ctx.editorUser, ctx.whiteboardId);
    assert.equal(wbRes.status, 400);
    assert.match(wbRes.body.error ?? "", /白板下不能导入子页面/);

    const fileRes = await postImport(ctx.editorUser, ctx.fileId);
    assert.equal(fileRes.status, 400);
    assert.match(fileRes.body.error ?? "", /文件下不能导入子页面/);

    const rowRes = await postImport(ctx.editorUser, ctx.rowId);
    assert.equal(rowRes.status, 400);
    assert.match(rowRes.body.error ?? "", /只能在普通页面下或空间根目录导入页面/);

    const tplRes = await postImport(ctx.editorUser, ctx.templateId);
    assert.equal(tplRes.status, 400);
    assert.match(tplRes.body.error ?? "", /父页面不存在/);

    // 4. 只读用户拒绝 403
    const viewerRes = await postImport(ctx.viewerUser, ctx.parentPageId);
    assert.equal(viewerRes.status, 403);
  });
});
