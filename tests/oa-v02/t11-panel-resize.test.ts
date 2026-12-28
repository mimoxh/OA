// T11 / 1.1：所有用 ContextPanel 的页面都能拖宽，宽度按模块各记各的；拖拽与双击的像素效果在 cdp/t11-rollout.mjs 里验。
import "../oa-5tasks/setup-db";
import { drainAfterTasks, renderNode, renderPage, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import ContactsPage from "@/app/(app)/contacts/page";
import DocsLayout from "@/app/(app)/docs/layout";
import MessagesLayout from "@/app/(app)/messages/layout";
import { ModuleNav } from "@/components/shell/module-nav";
import type { PanelResize } from "@/components/shell/panel-resize";
import { NAV_MODULES } from "@/lib/nav";
import { db } from "@/lib/db";
import { byAttr, loadModule, shownOn, type El } from "../oa-5tasks/support";

let userId = "";

before(async () => {
  const role = await db.role.create({ data: { key: "t11-panel", name: "t11-panel", permissions: JSON.stringify(["admin"]), permVersion: 2 } });
  userId = (await db.user.create({ data: { email: "panel@t11.test", name: "面板验收", passwordHash: "x", roleId: role.id } })).id;
});
after(async () => {
  await drainAfterTasks();
  await db.$disconnect();
});

const handleOf = (root: El, where: string): El => {
  const handles = byAttr(root, "data-panel-resize");
  assert.equal(handles.length, 1, `${where} 应恰好有一个宽度分隔条`);
  return handles[0];
};

async function layout(render: (props: never) => Promise<ReactNode>, pathname: string): Promise<El> {
  setSessionUser(userId);
  try {
    return renderNode(await render({ children: createElement("div", null, "内容") } as never), pathname);
  } finally {
    setSessionUser(null);
  }
}

describe("T11 左侧面板拖宽：全部页面接线", () => {
  it("消息、通讯录、云文档与每个业务模块（日历在 OA 模块下）都有分隔条，存储键互不相同，手机上隐藏", async () => {
    const handles = new Map<string, El>();
    handles.set("messages", handleOf(await layout(MessagesLayout as never, "/messages"), "/messages"));
    handles.set("docs", handleOf(await layout(DocsLayout as never, "/docs"), "/docs"));
    handles.set("contacts", handleOf(await renderPage(userId, ContactsPage, { pathname: "/contacts" }), "/contacts"));
    const modules = NAV_MODULES.filter((m) => m.items.length > 0);
    assert.ok(modules.some((m) => m.key === "oa" && m.items.some((i) => i.href === "/oa/calendar")), "日历属于 OA 模块");
    for (const m of modules) {
      handles.set(m.key, handleOf(renderNode(createElement(ModuleNav, { moduleKey: m.key, permissions: ["admin"] }), m.href), m.href));
    }
    const keys = [...handles.values()].map((h) => h.attrs["data-panel-resize"]);
    assert.ok(keys.every((k) => k && k !== "true"), "分隔条带出自己的存储键");
    assert.equal(new Set(keys).size, keys.length, `存储键不能共用：${keys.join("、")}`);
    for (const [name, h] of handles) {
      assert.ok(shownOn(h, "desktop") && !shownOn(h, "mobile"), `${name} 的分隔条只在桌面显示`);
      assert.match(h.attrs.title, /双击恢复默认/);
    }
    assert.equal(handles.get("messages")!.attrs["data-panel-resize"], "oa.im.listWidth", "消息沿用 T09 的键，已保存的宽度不丢");
  });

  it("modulePanel：同一模块始终是同一份规格；最窄最宽合理，且给右侧内容留足空间", async () => {
    const { modulePanel } = await loadModule<{ modulePanel: (key: string, label: string) => PanelResize }>("@/components/shell/panel-specs", ["modulePanel"]);
    const docs = modulePanel("docs", "云文档");
    assert.equal(modulePanel("docs", "云文档"), docs, "引用稳定，避免每次渲染重新量宽度");
    assert.equal(docs.storageKey, "oa.panel.docs.width");
    assert.notEqual(modulePanel("crm", "CRM").storageKey, docs.storageKey);
    assert.equal(docs.defaultWidth, 256, "默认宽度与原来一致");
    assert.ok(docs.minWidth >= 180 && docs.minWidth <= docs.defaultWidth && docs.maxWidth >= docs.defaultWidth && docs.maxWidth <= 520);
    assert.ok(docs.minContentWidth >= 400);
  });
});
