import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activateTab,
  BROWSER_KEEP_ALIVE_LIMIT,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  createInitialBrowserState,
  deactivateBrowser,
  hydrateBrowserState,
  navigateTab,
  openOrActivateTab,
  serializeTabsForStorage,
  setAlwaysExternalDomain,
  stepTabHistory,
} from "@/lib/browser/store-core";
import {
  classifyLinkClick,
  decodeRailWebPin,
  encodeRailWebPin,
  looksLikeWebUrlInput,
  normalizeUserUrlInput,
} from "@/lib/browser/url";
import { isRailPinKey, parseRailPins } from "@/lib/nav";

describe("Browser Store：同 URL 去重与 Keep-Alive 6 标签 LRU 保活池", () => {
  it("同归一化 URL 智能去重：再次打开相同网页直接激活既有标签而不重复新建", () => {
    let state = createInitialBrowserState();
    const r1 = openOrActivateTab(state, { url: "https://Example.COM:443", title: "示例站", now: 100 });
    state = r1.state;
    assert.equal(r1.created, true);
    assert.equal(state.tabs.length, 1);
    assert.equal(state.activeTabId, r1.tab.id);

    // 切回 OA 再以不同大小写与末尾斜杠打开同一 URL
    state = deactivateBrowser(state);
    assert.equal(state.activeTabId, null);

    const r2 = openOrActivateTab(state, { url: "https://example.com/", now: 200 });
    state = r2.state;
    assert.equal(r2.created, false);
    assert.equal(state.tabs.length, 1);
    assert.equal(state.activeTabId, r1.tab.id);
    assert.equal(r2.tab.lastActiveAt, 200);
  });

  it("Keep-Alive 保活上限（6 个）：第 7 个网页打开时按 LRU 自动休眠最久未活跃标签，点回后自动唤醒", () => {
    assert.equal(BROWSER_KEEP_ALIVE_LIMIT, 6);
    let state = createInitialBrowserState();
    const ids: string[] = [];

    for (let i = 1; i <= 6; i++) {
      const r = openOrActivateTab(state, { url: `https://site-${i}.example.com/`, now: i * 100 });
      state = r.state;
      ids.push(r.tab.id);
      assert.equal(r.evictedIds.length, 0);
    }

    // 再次活跃第 1 个标签，使其不再是最旧（最旧变为第 2 个）
    state = activateTab(state, ids[0], 700).state;

    // 打开第 7 个网页：应淘汰第 2 个进入 sleeping，保留侧栏图标且不销毁其余 6 个
    const r7 = openOrActivateTab(state, { url: "https://site-7.example.com/", now: 800 });
    state = r7.state;
    assert.equal(state.tabs.length, 7);
    assert.deepEqual(r7.evictedIds, [ids[1]]);
    assert.equal(state.tabs.find((t) => t.id === ids[1])?.sleeping, true);
    assert.equal(state.tabs.filter((t) => !t.sleeping).length, 6);
    assert.equal(state.activeTabId, r7.tab.id);

    // 切回 OA 模块：activeTabId 置空，但 6 个活跃标签保持保活不休眠
    state = deactivateBrowser(state);
    assert.equal(state.activeTabId, null);
    assert.equal(state.tabs.filter((t) => !t.sleeping).length, 6);

    // 点回休眠的第 2 个标签：唤醒它，同时 LRU 休眠下一个最久未用标签（第 3 个）
    const woken = activateTab(state, ids[1], 900);
    state = woken.state;
    assert.equal(woken.woken, true);
    assert.deepEqual(woken.evictedIds, [ids[2]]);
    assert.equal(state.tabs.find((t) => t.id === ids[1])?.sleeping, false);
    assert.equal(state.tabs.find((t) => t.id === ids[2])?.sleeping, true);
  });

  it("页面刷新水合（hydrateBrowserState）：忽略历史 web:v1: railPins 与旧 pinned 缓存，仅恢复临时标签且初始全为 sleeping", () => {
    const pinKey = encodeRailWebPin({ url: "http://192.168.124.220:3000", title: "Forgejo" })!;
    assert.ok(pinKey.startsWith("web:v1:"));

    // 仅存在历史 web:v1: railPins（及本地旧 pinned: true 记录）时，初始化标签数必须为 0
    const emptyFromLegacyPins = hydrateBrowserState({
      railPins: ["oa", "project:proj_1", pinKey],
      persistedTabs: [
        { id: "t-legacy-pin", url: "http://192.168.124.220:3000/", title: "Forgejo", faviconUrl: null, pinned: true, lastActiveAt: 10 },
      ],
      alwaysExternalDomains: [],
    });
    assert.equal(emptyFromLegacyPins.activeTabId, null);
    assert.equal(emptyFromLegacyPins.tabs.length, 0, "历史 web:v1: railPins 与 pinned: true 缓存不应生成常驻书签标签");

    // 若同时存在未关闭的临时标签，仅恢复临时标签且初始均为 sleeping 懒加载
    const state = hydrateBrowserState({
      railPins: ["oa", pinKey],
      persistedTabs: [
        { id: "t-forgejo", url: "http://192.168.124.220:3000/", title: "Forgejo", faviconUrl: null, pinned: true, lastActiveAt: 10 },
        { id: "t-temp", url: "https://docs.example.com/guide", title: "文档", faviconUrl: null, pinned: false, lastActiveAt: 20 },
      ],
      alwaysExternalDomains: ["GitHub.com", "github.com"],
    });

    assert.equal(state.activeTabId, null);
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0].id, "t-temp");
    assert.equal(state.tabs.every((t) => t.sleeping), true, "刷新恢复的标签必须全部处于懒加载休眠态");
    assert.deepEqual(state.alwaysExternalDomains, ["github.com"]);

    // 序列化写入本地缓存时不再包含 pinned 字段
    const serialized = serializeTabsForStorage(state.tabs);
    assert.equal(serialized.length, 1);
    assert.equal("pinned" in serialized[0], false);
  });

  it("标签内历史栈导航、单关、关闭其他标签与关闭全部网页标签（可彻底清空归零）", () => {
    let state = createInitialBrowserState();
    const rA = openOrActivateTab(state, { url: "https://a.example.com/1", now: 10 });
    state = rA.state;
    const rB = openOrActivateTab(state, { url: "https://b.example.com/", now: 20 });
    state = rB.state;
    const rC = openOrActivateTab(state, { url: "https://c.example.com/", now: 30 });
    state = rC.state;

    // 导航历史前进后退
    state = navigateTab(state, rA.tab.id, "https://a.example.com/2", 40).state;
    assert.equal(state.tabs.find((t) => t.id === rA.tab.id)?.historyIndex, 1);
    state = stepTabHistory(state, rA.tab.id, -1, 50).state;
    assert.equal(state.tabs.find((t) => t.id === rA.tab.id)?.url, "https://a.example.com/1");
    state = stepTabHistory(state, rA.tab.id, 1, 60).state;
    assert.equal(state.tabs.find((t) => t.id === rA.tab.id)?.url, "https://a.example.com/2");

    // 关闭单个标签 rC
    const cOne = closeTab(state, rC.tab.id);
    state = cOne.state;
    assert.deepEqual(cOne.closedIds, [rC.tab.id]);
    assert.equal(state.tabs.length, 2);

    // 关闭其他标签（仅保留 rA，关闭 rB）
    const co = closeOtherTabs(state, rA.tab.id);
    state = co.state;
    assert.deepEqual(co.closedIds, [rB.tab.id]);
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0].id, rA.tab.id);

    // 关闭全部网页标签（彻底清空归零）
    const ca = closeAllTabs(state);
    state = ca.state;
    assert.deepEqual(ca.closedIds, [rA.tab.id]);
    assert.equal(state.tabs.length, 0);
    assert.equal(state.activeTabId, null);
  });
});

describe("Browser Store：外链分流、域名外部打开偏好与零迁移书签编解码", () => {
  const oaOrigin = "http://192.168.124.220:3001";

  it("站内同源链接、/api/ 路由、修饰键、非左键、download、data-external-only 与非 http 协议一律放行", () => {
    const passthroughCases = [
      { href: "/docs/abc", currentOrigin: oaOrigin },
      { href: `${oaOrigin}/messages/conv-1`, currentOrigin: oaOrigin },
      { href: `${oaOrigin}/api/im/files/123?download=1`, currentOrigin: oaOrigin },
      { href: "https://external.example.com/", currentOrigin: oaOrigin, button: 1 },
      { href: "https://external.example.com/", currentOrigin: oaOrigin, metaKey: true },
      { href: "https://external.example.com/", currentOrigin: oaOrigin, ctrlKey: true },
      { href: "https://external.example.com/", currentOrigin: oaOrigin, shiftKey: true },
      { href: "https://external.example.com/", currentOrigin: oaOrigin, altKey: true },
      { href: "https://external.example.com/file.pdf", currentOrigin: oaOrigin, download: true },
      { href: "https://external.example.com/", currentOrigin: oaOrigin, externalOnly: true },
      { href: "mailto:alice@example.com", currentOrigin: oaOrigin },
      { href: "javascript:void(0)", currentOrigin: oaOrigin },
      { href: "#section-1", currentOrigin: oaOrigin },
    ];
    for (const c of passthroughCases) {
      assert.equal(classifyLinkClick(c).action, "passthrough", `应放行：${JSON.stringify(c)}`);
    }
  });

  it("普通外部链接进入 OA 内置浏览器；命中始终外部打开域名时分流至系统浏览器", () => {
    let state = createInitialBrowserState();
    const d1 = classifyLinkClick({
      href: "https://github.com/org/repo",
      currentOrigin: oaOrigin,
      alwaysExternalDomains: state.alwaysExternalDomains,
      button: 0,
    });
    assert.equal(d1.action, "open-in-browser");

    state = setAlwaysExternalDomain(state, "https://github.com/org/repo", true);
    const d2 = classifyLinkClick({
      href: "https://github.com/other/project",
      currentOrigin: oaOrigin,
      alwaysExternalDomains: state.alwaysExternalDomains,
      button: 0,
    });
    assert.equal(d2.action, "open-external");

    // 取消记住偏好后恢复内置浏览器打开
    state = setAlwaysExternalDomain(state, "github.com", false);
    const d3 = classifyLinkClick({
      href: "https://github.com/other/project",
      currentOrigin: oaOrigin,
      alwaysExternalDomains: state.alwaysExternalDomains,
      button: 0,
    });
    assert.equal(d3.action, "open-in-browser");
  });

  it("网址输入自动补全与 Cmd+K 网址识别不误伤普通搜索词", () => {
    assert.equal(normalizeUserUrlInput("192.168.124.220:3000"), "http://192.168.124.220:3000/");
    assert.equal(normalizeUserUrlInput("github.com/openai"), "https://github.com/openai");
    assert.equal(normalizeUserUrlInput("javascript:alert(1)"), null);

    assert.equal(looksLikeWebUrlInput("192.168.124.220:8642"), "http://192.168.124.220:8642/");
    assert.equal(looksLikeWebUrlInput("docs.feishu.cn/wiki/abc"), "https://docs.feishu.cn/wiki/abc");
    assert.equal(looksLikeWebUrlInput("项目周报"), null);
    assert.equal(looksLikeWebUrlInput("/docs/123"), null);
    assert.equal(looksLikeWebUrlInput("v1.2"), null);
  });

  it("历史 User.railPins 兼容性：非网页项正常解析，历史 web:v1: 编解码保持向后兼容不破坏其他固定项", () => {
    const key = encodeRailWebPin({
      url: "http://192.168.124.220:3000/explore",
      title: "飞牛 Forgejo 代码库",
      faviconUrl: "http://192.168.124.220:3000/assets/img/favicon.svg",
    });
    assert.ok(key);
    assert.equal(isRailPinKey(key), true);
    assert.equal(isRailPinKey("web:javascript:alert(1)"), false);

    const parsed = parseRailPins(JSON.stringify(["oa", "project:proj_1", key, "web:bad"]));
    assert.deepEqual(parsed, ["oa", "project:proj_1", key]);

    const decoded = decodeRailWebPin(key);
    assert.equal(decoded?.url, "http://192.168.124.220:3000/explore");
    assert.equal(decoded?.title, "飞牛 Forgejo 代码库");
    assert.equal(decoded?.faviconUrl, "http://192.168.124.220:3000/assets/img/favicon.svg");
  });
});
