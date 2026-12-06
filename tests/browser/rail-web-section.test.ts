import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BrowserContext,
  BrowserProvider,
  createExternalLinkMenuItems,
  type BrowserContextValue,
} from "@/components/browser/browser-store";
import { buildRailWebTabMenuItems, RailWebSection } from "@/components/browser/rail-web-section";
import {
  closeAllTabs,
  closeTab,
  createInitialBrowserState,
  openOrActivateTab,
  type BrowserState,
} from "@/lib/browser/store-core";
import { encodeRailWebPin } from "@/lib/browser/url";

function makeBrowserValue(state: BrowserState, overrides: Partial<BrowserContextValue> = {}): BrowserContextValue {
  const activeTab = state.activeTabId ? state.tabs.find((t) => t.id === state.activeTabId) ?? null : null;
  return {
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    activeTab,
    alwaysExternalDomains: state.alwaysExternalDomains,
    nativeWebview: false,
    keepAliveLimit: 6,
    openUrl: () => null,
    activateTab: () => {},
    deactivate: () => {},
    navigate: () => false,
    goBack: () => {},
    goForward: () => {},
    reloadTab: () => {},
    closeTab: () => {},
    closeOtherTabs: () => {},
    closeAllTabs: () => {},
    setDomainAlwaysExternal: () => {},
    setTabLoading: () => {},
    setTabForceIframe: () => {},
    ...overrides,
  };
}

function renderSection(value: BrowserContextValue | null, expanded: boolean): string {
  if (!value) return renderToStaticMarkup(createElement(RailWebSection, { expanded }));
  return renderToStaticMarkup(
    createElement(BrowserContext.Provider, { value }, createElement(RailWebSection, { expanded })),
  );
}

describe("RailWebSection：无添加按钮、无固定书签、零打开时完全隐身", () => {
  it("0 个打开标签时（折叠态与展开态）渲染为空，无 + 按钮且无残留分隔线", () => {
    const emptyCtx = makeBrowserValue(createInitialBrowserState());

    for (const expanded of [false, true]) {
      const htmlWithCtx = renderSection(emptyCtx, expanded);
      assert.equal(htmlWithCtx, "", `expanded=${expanded} 无标签时必须渲染为空字符串`);
      assert.ok(!htmlWithCtx.includes("data-rail-web-section"));
      assert.ok(!htmlWithCtx.includes("data-rail-web-add"));
      assert.ok(!htmlWithCtx.includes("data-rail-web-add-form"));
      assert.ok(!htmlWithCtx.includes("h-px w-8 bg-line"));
      assert.ok(!htmlWithCtx.includes("打开的网页"));

      const htmlNoCtx = renderSection(null, expanded);
      assert.equal(htmlNoCtx, "", `expanded=${expanded} 无 Provider 时必须渲染为空字符串`);
    }
  });

  it("BrowserProvider 收到历史 web:v1: railPins 时不会在初始化生成常驻书签标签", () => {
    const legacyWebPin = encodeRailWebPin({
      url: "https://example.com/legacy-bookmark",
      title: "历史固定网页",
    })!;
    assert.ok(legacyWebPin.startsWith("web:v1:"));

    for (const expanded of [false, true]) {
      const html = renderToStaticMarkup(
        createElement(
          BrowserProvider,
          { userId: "user-legacy-1", railPins: ["oa", "project:proj_1", legacyWebPin] },
          createElement(RailWebSection, { expanded }),
        ),
      );
      assert.equal(html, "", `expanded=${expanded} 历史 web:v1: railPins 不应在左侧栏生成常驻书签`);
    }
  });

  it("打开外链生成临时标签后正常展示并含悬停关闭按钮，关闭归零后整区再次隐身", () => {
    let state = createInitialBrowserState();
    const opened = openOrActivateTab(state, {
      url: "https://docs.example.com/guide",
      title: "外部文档",
      now: 1000,
    });
    state = opened.state;

    for (const expanded of [false, true]) {
      const html = renderSection(makeBrowserValue(state), expanded);
      assert.ok(html.includes("data-rail-web-section"), "有临时网页标签时应渲染网页分区");
      assert.ok(html.includes(`data-rail-web-tab="${opened.tab.id}"`), "应渲染临时网页标签");
      assert.ok(html.includes(`data-rail-web-close="${opened.tab.id}"`), "每个打开网页标签必须带有关闭按钮");
      assert.ok(html.includes("外部文档"), "应显示网页标题");
      assert.ok(!html.includes("data-rail-web-add"), "绝不应渲染 + 添加网页按钮");
      assert.ok(!html.includes("data-rail-web-add-form"), "绝不应渲染 + 添加网页表单");
      assert.ok(!html.includes("data-web-pinned"), "不应残留固定书签属性");
      assert.ok(!html.includes("已固定"), "不应渲染任何固定图钉角标或提示");
      if (expanded) {
        assert.ok(html.includes("打开的网页"), "展开态应显示分区标题");
      } else {
        assert.ok(html.includes("h-px w-8 bg-line"), "折叠态有标签时应显示分隔线");
      }
    }

    // 单关最后一个标签后应归零隐身
    const afterClose = closeTab(state, opened.tab.id).state;
    assert.equal(afterClose.tabs.length, 0);
    assert.equal(renderSection(makeBrowserValue(afterClose), false), "");
    assert.equal(renderSection(makeBrowserValue(afterClose), true), "");

    // 多标签执行关闭全部后也彻底归零隐身
    const s1 = openOrActivateTab(afterClose, { url: "https://a.example.com/", now: 2000 }).state;
    const s2 = openOrActivateTab(s1, { url: "https://b.example.com/", now: 2100 }).state;
    assert.equal(s2.tabs.length, 2);
    const cleared = closeAllTabs(s2).state;
    assert.equal(cleared.tabs.length, 0);
    assert.equal(renderSection(makeBrowserValue(cleared), false), "");
    assert.equal(renderSection(makeBrowserValue(cleared), true), "");
  });

  it("网页标签右键菜单不含固定书签项，仅保留刷新/复制/外部打开/关闭/关闭其他/关闭全部", () => {
    const state = openOrActivateTab(createInitialBrowserState(), {
      url: "https://example.com/page",
      title: "示例页",
      now: 1000,
    }).state;
    const tab = state.tabs[0];
    const called: string[] = [];
    const actions = {
      activateTab: (id: string) => called.push(`activate:${id}`),
      reloadTab: (id: string) => called.push(`reload:${id}`),
      closeTab: (id: string) => called.push(`close:${id}`),
      closeOtherTabs: (id: string) => called.push(`close-others:${id}`),
      closeAllTabs: () => called.push("close-all"),
    };

    const singleItems = buildRailWebTabMenuItems(actions, tab, 1);
    const keys = singleItems.map((i) => i.key);
    assert.deepEqual(keys, ["reload", "copy-url", "open-external", "sep-close", "close", "close-others", "close-all"]);
    for (const item of singleItems) {
      if ("label" in item && typeof item.label === "string") {
        assert.ok(!item.label.includes("固定"), `网页标签右键菜单不应含固定项：${item.label}`);
      }
    }

    const closeItem = singleItems.find((i) => i.key === "close");
    assert.ok(closeItem && !("kind" in closeItem));
    assert.notEqual(closeItem.hidden, true, "关闭标签页不可被隐藏");
    assert.ok(closeItem.onSelect);
    closeItem.onSelect();

    const closeOthersSingle = singleItems.find((i) => i.key === "close-others");
    assert.ok(closeOthersSingle && !("kind" in closeOthersSingle));
    assert.equal(closeOthersSingle.disabled, true, "仅 1 个标签时关闭其他应禁用");

    const multiItems = buildRailWebTabMenuItems(actions, tab, 3);
    const closeOthersMulti = multiItems.find((i) => i.key === "close-others");
    const closeAllMulti = multiItems.find((i) => i.key === "close-all");
    assert.ok(closeOthersMulti && !("kind" in closeOthersMulti) && !closeOthersMulti.disabled);
    assert.ok(closeAllMulti && !("kind" in closeAllMulti) && !closeAllMulti.disabled);
    assert.ok(closeOthersMulti.onSelect);
    assert.ok(closeAllMulti.onSelect);
    closeOthersMulti.onSelect();
    closeAllMulti.onSelect();

    assert.deepEqual(called, [`close:${tab.id}`, `close-others:${tab.id}`, "close-all"]);
  });

  it("全站外链右键菜单不含固定书签项，保留 OA 标签页打开 / 系统浏览器打开 / 复制链接", () => {
    const openedUrls: Array<{ url: string; title?: string }> = [];
    const items = createExternalLinkMenuItems({
      externalUrl: "https://example.com/docs",
      title: "外部参考",
      onOpenInBrowser: (url, opts) => openedUrls.push({ url, title: opts?.title }),
      onOpenInSystemBrowser: () => {},
      onCopyUrl: () => {},
    });

    const keys = items.map((i) => i.key);
    assert.deepEqual(keys, ["__ext_link_host", "__ext_link_open_oa", "__ext_link_open_sys", "__ext_link_copy"]);
    assert.ok(!keys.includes("__ext_link_pin"), "外链右键菜单不应含 __ext_link_pin");
    for (const item of items) {
      if ("label" in item && typeof item.label === "string") {
        assert.ok(!item.label.includes("固定"), `外链右键菜单不应含固定文案：${item.label}`);
      }
    }

    const openInOa = items.find((i) => i.key === "__ext_link_open_oa");
    assert.ok(openInOa && !("kind" in openInOa));
    assert.ok(openInOa.onSelect);
    openInOa.onSelect();
    assert.deepEqual(openedUrls, [{ url: "https://example.com/docs", title: "外部参考" }]);
  });

  it("内置浏览器顶部工具栏不含固定书签图钉按钮，保留关闭与外部打开能力", async () => {
    // ShareWebDialog 间接依赖 Server Action → server-only 与 Next AppRouterContext
    const serverOnly = require.resolve("server-only");
    require.cache[serverOnly] = { id: serverOnly, filename: serverOnly, loaded: true, exports: {} } as NodeJS.Module;
    const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
    const { BrowserWorkspaceLayer } = await import("@/components/browser/browser-workspace");

    const fakeRouter = {
      back: () => {},
      forward: () => {},
      refresh: () => {},
      push: () => {},
      replace: () => {},
      prefetch: () => {},
      bfcacheId: "",
    };

    const state = openOrActivateTab(createInitialBrowserState(), {
      url: "https://example.com/workspace",
      title: "工作区网页",
      now: 1000,
    }).state;
    const html = renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: fakeRouter },
        createElement(
          BrowserContext.Provider,
          { value: makeBrowserValue(state) },
          createElement(BrowserWorkspaceLayer, { desktopApp: false }),
        ),
      ),
    );
    assert.ok(html.includes("data-browser-toolbar"), "应渲染浏览器顶部工具栏");
    assert.ok(html.includes('data-browser-close="1"'), "应保留关闭标签页按钮");
    assert.ok(html.includes('data-browser-open-external="1"'), "应保留系统浏览器打开按钮");
    assert.ok(!html.includes("data-browser-pin"), "工具栏不应包含固定书签按钮");
    assert.ok(!html.includes("固定到左侧栏"), "工具栏不应出现固定到左侧栏文案");
  });
});
