// Seam 3（PRJ001-30 / 24）统一页面宽度（#27）、看板列铺满（#28）、三处存量溢出（#29）。
// 这里查渲染出来的结构和 Token 的取值；像素层面的结果（居中、不横向滚动、右侧不留白、金额不出卡片）在 cdp/wide-layout.mjs 里用五种视口量。
import "./setup-db";
import { loadCurrentUser, renderNode, renderPage } from "./render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Lock } from "lucide-react";
import { createElement } from "react";
import ProjectPage from "@/app/(app)/pms/projects/[id]/page";
import { BoardView } from "@/components/base/views/board-view";
import { Badge } from "@/components/ui/badge";
import { Page } from "@/components/ui/page";
import { presetViews } from "@/lib/base/server/views";
import { getTableTemplate } from "@/lib/base/templates";
import { db } from "@/lib/db";
import { TASK_STATUS } from "@/lib/labels";
import { createProject } from "@/lib/pms/service";
import { all, byAttr, classesOf, pending, read, sourceFiles, textOf, type El } from "./support";

/** 元素最大宽度的取值。只认 globals.css 里的变量：max-w-page（--container-page）、max-w-(--x)、max-w-[var(--x)]；写死像素算没有用 Token */
function maxWidthToken(el: El): string {
  const [cls, ...more] = classesOf(el).filter((c) => c.startsWith("max-w-"));
  assert.deepEqual(more, [], "只有一个最大宽度");
  const [, ref, wrapped, name] = /^max-w-(?:\((--[\w-]+)\)|\[var\((--[\w-]+)\)\]|([a-z][\w-]*))$/.exec(cls ?? "") ?? [];
  const variable = ref ?? wrapped ?? (name && `--container-${name}`);
  assert.ok(variable, `${cls} 应引用 globals.css 里的宽度 Token`);
  return tokenValue(variable);
}
function tokenValue(variable: string): string {
  const value = new RegExp(`${variable}:\\s*([^;]+);`).exec(read("src/app/globals.css"))?.[1];
  const alias = /^var\((--[\w-]+)\)$/.exec(value ?? "")?.[1];
  return alias ? tokenValue(alias) : (value ?? `${variable} 没有定义`);
}

after(() => db.$disconnect());

describe("#27 页面宽度统一成 Token", () => {
  const root = (wide: boolean) => all(renderNode(createElement(Page, { wide } as Parameters<typeof Page>[0], "内容")))[0];

  it("普通页最宽 1120px、宽版最宽 1600px，都取自 globals.css 里的 Token，水平居中", pending("#27 宽度 Token"), () => {
    assert.equal(maxWidthToken(root(false)), "1120px");
    assert.equal(maxWidthToken(root(true)), "1600px");
    for (const wide of [true, false]) assert.ok(classesOf(root(wide)).includes("mx-auto"));
  });

  it("工作台、/studio 和其他页面都不再自己指定最大宽度", pending("#27 宽度 Token"), () => {
    assert.deepEqual(
      sourceFiles("src").filter((f) => /<Page\b[^>]*\bmax-w-/.test(read(f))),
      [],
    );
    for (const f of ["src/app/(app)/work/page.tsx", "src/app/(app)/studio/page.tsx"]) assert.match(read(f), /<Page\b[^>]*\bwide\b/, f);
  });

  it("设计规范写明两档宽度", pending("#27 宽度 Token"), () => {
    const doc = read("docs/OA_DESIGN_SYSTEM.md");
    for (const width of ["1120", "1600"]) assert.ok(doc.includes(width), width);
  });
});

describe("#28 看板列随容器铺满", () => {
  const board = () => {
    const statuses = Object.keys(TASK_STATUS) as (keyof typeof TASK_STATUS)[];
    const noop = () => {};
    return renderNode(
      createElement(BoardView, {
        table: { tableKind: "base", tableRef: "pms.task" },
        properties: getTableTemplate("pms.task")!.fields,
        view: presetViews("pms.task").find((v) => v.id === "preset_board")!,
        rows: [],
        serverGroups: statuses.map((s) => ({ key: s, label: TASK_STATUS[s].label, color: "gray", total: 0, rows: [], nextCursor: null })),
        members: [],
        relatedDatabases: {},
        canWrite: false,
        onOpenRow: noop,
        onCreateRowWithProps: noop,
        onDeleteRows: noop,
        onUpdateProperty: noop,
        onUpdateRelation: noop,
      }),
    );
  };

  it("每列最窄 288px、平分剩余宽度，不再是固定宽", pending("#28 看板自适应"), () => {
    const columns = byAttr(board(), "data-board-col");
    assert.equal(columns.length, 4);
    const { class: cls = "", style = "" } = columns[0].parent!.attrs;
    assert.ok(`${cls} ${style}`.replace(/[\s_]/g, "").includes("minmax(288px,1fr)"), `看板容器：${cls} ${style}`);
    for (const c of columns) assert.deepEqual(classesOf(c).filter((x) => /^w-(\[\d|\d)/.test(x)), [], c.attrs["data-board-col"]);
  });

  it("放不下时在看板里横向滚动，不撑宽页面", () => {
    const [column] = byAttr(board(), "data-board-col");
    const scrolls = (el: El | null): boolean => !!el && (classesOf(el).includes("overflow-x-auto") || scrolls(el.parent));
    assert.ok(scrolls(column.parent));
  });
});

describe("#29 三处存量溢出（第三处 CRM 概览的金额只能量像素，见 CDP 脚本）", () => {
  let userId = "";
  let projectId = "";

  before(async () => {
    const role = await db.role.create({ data: { key: "member-5t", name: "成员", permissions: JSON.stringify(["pms:view", "pms:write"]), permVersion: 2, dataScopes: JSON.stringify({ pms: "SELF" }) } });
    userId = (await db.user.create({ data: { email: "pm@oa5.test", name: "张明", passwordHash: "x", roleId: role.id } })).id;
    projectId = (await createProject(db, (await loadCurrentUser(userId))!, { name: "Alpha", ownerId: userId })).id;
  });

  it("项目图标不比标题旁的图标框大", pending("#29 项目图标"), async () => {
    const page = await renderPage(userId, ProjectPage, { pathname: `/pms/projects/${projectId}`, params: { id: projectId } });
    const title = all(page, (e) => e.tag === "h1")[0];
    const siblings = title.parent!.children;
    const frame = siblings[siblings.indexOf(title) - 1] as El;
    const size = (e: El) => Number(classesOf(e).find((c) => /^size-\d+$/.test(c))?.slice("size-".length) ?? 0);
    assert.ok(size(frame) > 0, "标题左侧是图标框");
    assert.deepEqual(all(frame, (e) => size(e) > size(frame)).map((e) => e.attrs.class), []);
  });

  it("Badge 里的图标和文字在同一个弹性行里，图标不会把文字挤到下一行", pending("#29 Badge 图标"), () => {
    // 全站五处用法的两种写法：图标 + 文字；图标 + 文字 + 等宽的取值（Webhook 机器人的运行设置）
    const cases = [["系统内置"], ["模型", createElement("span", { key: "v", className: "ml-1 font-mono" }, "gpt")]];
    for (const rest of cases) {
      const badge = all(renderNode(createElement(Badge, null, createElement(Lock, { key: "i", className: "mr-1 size-3" }), ...rest)))[0];
      const row = all(badge, (e) => e.tag === "svg")[0].parent!;
      assert.ok(classesOf(row).some((c) => c === "flex" || c === "inline-flex"), row.attrs.class ?? "图标的父元素没有布局类");
      assert.ok(classesOf(row).includes("items-center"));
      assert.equal(textOf(row), textOf(badge));
    }
  });

  it("只有文字的 Badge 照旧：一个语义圆点加文字", () => {
    const badge = all(renderNode(createElement(Badge, { color: "green" }, "已启用")))[0];
    assert.equal(textOf(badge), "已启用");
    assert.equal(all(badge, (e) => classesOf(e).includes("size-[7px]")).length, 1);
  });
});
