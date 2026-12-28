import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button } from "@/components/ui/button";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Avatar, resolveMorandiColor } from "@/components/ui/avatar";
import { StatCard } from "@/components/ui/page";
import { Switch } from "@/components/oa/switch";
import { SpotlightSurface } from "@/components/ui/spotlight";
import { cn } from "@/lib/utils";
import { VIRTUAL_ROW_HEIGHT } from "@/components/base/lib/virtual-window";

const ROOT = process.cwd();
/** 全仓库唯一可以用毛玻璃的文件：盖在个性化背景上的资料卡片 */
const GLASS_FILE = "src/components/contacts/profile-glass-card.tsx";
const read = (rel: string) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

/** 去掉注释后的声明：[选择器, 属性, 值]；@media 等外层只影响 reduced */
function declarations(css: string) {
  const out: { selector: string; property: string; value: string; reduced: boolean }[] = [];
  const stack: string[] = [];
  let buffer = "";
  const flush = () => {
    const match = /^\s*([\w-]+)\s*:\s*([\s\S]+)$/.exec(buffer);
    if (match) out.push({ selector: stack.at(-1) ?? "", property: match[1], value: match[2].trim(), reduced: stack.some((s) => s.includes("prefers-reduced-motion")) });
    buffer = "";
  };
  for (const char of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
    if (char === "{") {
      stack.push(buffer.trim().replace(/\s+/g, " "));
      buffer = "";
    } else if (char === "}") {
      flush();
      stack.pop();
    } else if (char === ";") flush();
    else buffer += char;
  }
  return out;
}

/** 样式表里 lint 看不到的红线：写死的时长、写死的白色、减弱动效时没有关闭的动画 */
function cssViolations(css: string): string[] {
  const all = declarations(css);
  const still = new Set(all.filter((d) => d.reduced && d.property === "animation" && /^none\b/.test(d.value)).flatMap((d) => d.selector.split(",").map((s) => s.trim())));
  const out: string[] = [];
  for (const { selector, property, value, reduced } of all) {
    if (property.startsWith("--")) {
      const utility = /^--animate-(.+)$/.exec(property)?.[1];
      if (utility && !still.has(`.animate-${utility}`)) out.push(`.animate-${utility}: 减弱动效时没有关闭`);
      if (utility && /\d\s*m?s\b/.test(value)) out.push(`${property}: 写死的时长`);
      continue;
    }
    if (/#fff(?:fff)?\b/i.test(value)) out.push(`${selector} { ${property} }: 写死的白色`);
    if (reduced) continue;
    if (/^(?:transition|animation)/.test(property) && /\d\s*m?s\b/.test(value)) out.push(`${selector} { ${property} }: 写死的时长`);
    if (property === "animation" && !/^none\b/.test(value)) {
      for (const one of selector.split(",").map((s) => s.trim())) if (!still.has(one)) out.push(`${one}: 减弱动效时没有关闭`);
    }
  }
  return out;
}

describe("通透液态玻璃设计系统治理与静态红线", () => {
  it("样式表只用时长 Token 与表面 Token，且每个动画都在 prefers-reduced-motion 下关闭", () => {
    for (const file of walkFiles(path.resolve(ROOT, "src"), new Set([".css"]))) {
      assert.deepEqual(cssViolations(fs.readFileSync(file, "utf8")), [], path.relative(ROOT, file));
    }
    // 反例：检查本身确实会报错
    assert.deepEqual(cssViolations(".a { transition: transform 520ms var(--ease-standard); }"), [".a { transition }: 写死的时长"]);
    assert.deepEqual(cssViolations(".a { color: #fff; } :root { --surface-panel: #ffffff; }"), [".a { color }: 写死的白色"]);
    assert.deepEqual(cssViolations(".a { animation: spin var(--duration-slow) infinite; }"), [".a: 减弱动效时没有关闭"]);
    assert.deepEqual(cssViolations("@theme { --animate-x: x 1.4s infinite; }"), [".animate-x: 减弱动效时没有关闭", "--animate-x: 写死的时长"]);
    assert.deepEqual(cssViolations(".a { animation: x var(--duration-slow); } @media (prefers-reduced-motion: reduce) { .a { animation: none !important; } }"), []);
  });

  it("cn 认识时长、曲线与页面宽度 Token，后写的覆盖先写的", () => {
    assert.equal(cn("duration-fast ease-move", "duration-instant ease-exit"), "duration-instant ease-exit");
    assert.equal(cn("max-w-page", "max-w-page-wide"), "max-w-page-wide");
    assert.equal(cn("max-w-page-wide", "max-w-sm"), "max-w-sm");
  });

  it("仓库内已固化 AI 可读设计规范，并显式禁止 @astryxdesign/*", () => {
    const doc = read("docs/OA_DESIGN_SYSTEM.md");
    const agents = read("AGENTS.md");
    const pkg = read("package.json");

    assert.match(doc, /通透液态玻璃/);
    assert.match(doc, /@astryxdesign/);
    assert.match(doc, /--surface-app/);
    assert.match(doc, /--ease-expressive/);

    assert.match(agents, /<!-- OA-DESIGN:START -->/);
    assert.match(agents, /<!-- OA-DESIGN:END -->/);
    assert.match(agents, /严禁运行 `astryx init` 或安装\/引入 `@astryxdesign\/\*`/);

    // AGENTS.md 设计规范块字面首行必须紧接 <!-- OA-DESIGN:START --> 声明禁用 astryx init 与 @astryxdesign/*
    const startMatch = agents.match(/<!-- OA-DESIGN:START -->\r?\n([^\r\n]+)/);
    assert.ok(startMatch, "AGENTS.md 缺少 <!-- OA-DESIGN:START --> 后的首行内容");
    assert.match(startMatch[1], /astryx init/);
    assert.match(startMatch[1], /@astryxdesign\/\*/);

    assert.doesNotMatch(pkg, /@astryxdesign/);
  });

  it("globals.css 完整定义通透液态玻璃 Token、五档时长、四条物理曲线与减动效降级", () => {
    const css = read("src/app/globals.css");
    assert.doesNotMatch(css, /oa-btn-obsidian|#(?:6366f1|a855f7|06b6d4)|transition:\s*all\b/);
    assert.match(css, /--frosted-surface: linear-gradient\(180deg, rgba\(255,255,255,\.94\), rgba\(230,235,241,\.79\)\)/);
    assert.match(css, /--dot-blue: #607d96/);
    assert.match(css, /@supports not \(backdrop-filter/);
    const requiredTokens = [
      "blur(22px) saturate(1.6)", "#262930", "#353941", "#5d6470", "#8c93a0", "Noto Sans SC", "Inter",
      "--surface-app:",
      "--surface-panel:",
      "--surface-panel-soft:",
      "--surface-sunken:",
      "--ink-1:",
      "--ink-2:",
      "--ink-3:",
      "--ink-4:",
      "--brand:",
      "--frosted-surface:",
      "--keycap-surface:",
      "--dot-blue:",
      "--dot-amber:",
      "--dot-teal:",
      "--dot-violet:",
      "--dot-red:",
      "--dock-bg:",
      "--glow-1:",
      "--duration-instant: 70ms",
      "--duration-fast: 175ms",
      "--duration-medium: 360ms",
      "--duration-slow: 900ms",
      "--duration-exit: 155ms",
      "--ease-standard:",
      "--ease-expressive:",
      "--ease-move:",
      "--ease-exit:",
      "prefers-reduced-motion: reduce",
    ];
    for (const token of requiredTokens) {
      assert.ok(css.includes(token), `globals.css 缺少规范 Token: ${token}`);
    }
    // 禁用衬线体（允许 sans-serif，不允许独立 serif）
    assert.doesNotMatch(css, /font-serif|Georgia|Times New Roman|Songti|Noto Serif|Playfair/i);
  });

  it("组件直接使用 backdrop-blur 的唯一例外：个性化背景上的信息卡片，而且规范文档写明了是哪个文件", () => {
    assert.match(read(GLASS_FILE), /\bbackdrop-blur\b/, "例外文件自己要用到毛玻璃，否则应取消例外");
    assert.ok(read("docs/OA_DESIGN_SYSTEM.md").includes(GLASS_FILE), "规范文档应写明唯一例外的文件");
  });

  it("src/ 全量源码满足集中管理玻璃、零衬线字体、零外部 Google Fonts 与零 @astryxdesign 引入", () => {
    const files = walkFiles(path.resolve(ROOT, "src"), new Set([".ts", ".tsx", ".css"]));
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);
      assert.doesNotMatch(text, /\btransition-all\b|transition:\s*all\b/, rel);
      if (rel.replaceAll("\\", "/") !== GLASS_FILE && rel.replaceAll("\\", "/") !== "src/app/globals.css") assert.doesNotMatch(text, /\bbackdrop-blur\b|backdrop-filter\s*:|\bbackdropFilter\b/i, `${rel} 不得使用毛玻璃 backdrop-blur/backdrop-filter，复用 globals.css 玻璃原语`);
      assert.doesNotMatch(text, /\bfont-serif\b|\b(?:Georgia|Times New Roman|Songti|SimSun|Noto Serif|Playfair)\b/i, `${rel} 不得使用衬线字体，用 --font-sans`);
      assert.doesNotMatch(text, /next\/font\/google/, `${rel} 不得引入外部 next/font/google`);
      assert.doesNotMatch(text, /@astryxdesign/, `${rel} 严禁引入 @astryxdesign/*`);
    }
  });

  it("云文档编辑器样式强制无衬线现代排版", () => {
    const editorCss = read("src/components/docs/editor/editor.css");
    assert.match(editorCss, /var\(--font-sans\)/);
    assert.match(editorCss, /var\(--font-mono\)/);
    assert.doesNotMatch(editorCss, /Georgia|Songti|Noto Serif|Times New Roman|font-serif/i);
  });
});

describe("通透液态玻璃精工基础组件渲染契约", () => {
  it("Button 主操作使用浅色玻璃样式，默认按钮使用纯白键帽样式", () => {
    const primaryHtml = renderToStaticMarkup(createElement(Button, { variant: "primary" }, "新建任务"));
    const defaultHtml = renderToStaticMarkup(createElement(Button, { variant: "default" }, "筛选"));
    assert.match(primaryHtml, /oa-btn-frosted/);
    assert.match(defaultHtml, /oa-btn-keycap/);
  });

  it("Badge 与 StatusBadge 采用 7px 语义微圆点而非高饱和糖果胶囊底色", () => {
    const badgeHtml = renderToStaticMarkup(createElement(Badge, { color: "blue" }, "进行中"));
    const statusHtml = renderToStaticMarkup(
      createElement(StatusBadge, { value: "IN_PROGRESS", map: { IN_PROGRESS: { label: "进行中", color: "blue" } } }),
    );
    assert.match(badgeHtml, /size-\[7px\].*rounded-full.*bg-\[var\(--dot-blue\)\]/);
    assert.doesNotMatch(badgeHtml, /bg-tag-blue/);
    assert.match(statusHtml, /进行中/);
    assert.match(statusHtml, /bg-\[var\(--dot-blue\)\]/);
  });

  it("StatCard 按数值的字符数和卡片宽度定字号：纯文字、数字和套了标签的值都数得对", () => {
    const chars = (value: ReactNode) => /--chars:(\d+)/.exec(renderToStaticMarkup(createElement(StatCard, { label: "金额", value })))?.[1];
    assert.equal(chars("¥13,538,678.90"), "14");
    assert.equal(chars(8), "1");
    assert.equal(chars(createElement("span", { className: "text-danger" }, "¥796,000.00")), "11");
    assert.equal(chars(createElement("span", null, 12, " ", createElement("span", null, "/"), " ", 7)), "6");
  });

  it("Avatar 将历史高饱和色稳定归敛为莫兰迪冷调色板", () => {
    const morandi = resolveMorandiColor("#ff0000", "张明");
    assert.match(morandi, /^#[0-9A-Fa-f]{6}$/);
    assert.notEqual(morandi.toLowerCase(), "#ff0000");
    assert.equal(resolveMorandiColor("#ff0000", "张明"), morandi);
    const avatarHtml = renderToStaticMarkup(createElement(Avatar, { name: "张明", color: "#2383e2", size: 32 }));
    assert.match(avatarHtml, /张/);
  });

  it("Switch 保留拉伸旋钮结构，SpotlightSurface 渲染追光容器", () => {
    const switchHtml = renderToStaticMarkup(createElement(Switch, { checked: true, onChange: () => {}, label: "启用" }));
    assert.match(switchHtml, /oa-switch/);
    assert.match(switchHtml, /oa-switch-knob/);
    const spotlightHtml = renderToStaticMarkup(createElement(SpotlightSurface, null, "内容"));
    assert.match(spotlightHtml, /oa-spotlight/);
  });
});

describe("QA 复验回归守卫（Dock 居中 / 虚拟行高 / 减动效 / 退场 / 单层框 / tabular-nums）", () => {
  it("悬浮浅玻璃 Dock 消除双重水平位移并防断行", () => {
    const css = read("src/app/globals.css");
    const dockKeyframes = css.match(/@keyframes\s+oa-dock-rise\s*\{[\s\S]*?\n\s*\}/);
    assert.ok(dockKeyframes, "globals.css 缺少 oa-dock-rise 关键帧");
    assert.doesNotMatch(dockKeyframes[0], /-50%/, "oa-dock-rise 不得包含水平 -50% 位移");

    const ws = read("src/components/base/base-workspace.tsx");
    const dockBlock = ws.slice(ws.indexOf("data-bulk-dock") - 260, ws.indexOf("data-bulk-dock") + 900);
    assert.match(dockBlock, /inset-x-0[\s\S]*?flex justify-center/);
    assert.doesNotMatch(dockBlock, /-translate-x-1\/2/);
    assert.match(dockBlock, /whitespace-nowrap/);
  });

  it("多维表格虚拟滚动行高常数与 TableView 锁定高度 1:1 对齐", () => {
    assert.equal(VIRTUAL_ROW_HEIGHT, 42);
    const tv = read("src/components/base/views/table-view.tsx");
    assert.match(tv, /height:\s*VIRTUAL_ROW_HEIGHT/);
    assert.match(tv, /virtual\s*\?\s*"h-\[42px\] py-0"/);
    assert.match(tv, /h-\[40px\]/);
  });

  it("globals.css 消费 --duration-slow、统一 font-mono tabular-nums 且减动效覆盖分段滑块指示器", () => {
    const css = read("src/app/globals.css");
    assert.match(css, /oa-conic-spin\s+calc\(var\(--duration-slow\)/);
    assert.match(css, /oa-shimmer-sweep\s+calc\(var\(--duration-slow\)/);
    assert.match(css, /\.font-mono\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
    const reduceBlock = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    assert.match(reduceBlock, /\.oa-spring-indicator/);
    assert.match(reduceBlock, /transition-duration:\s*0ms\s*!important/);

    for (const rel of [
      "src/components/base/base-workspace.tsx",
      "src/components/ai-studio/center/studio-tabs.tsx",
      "src/components/ui/tabs.tsx",
    ]) {
      const text = read(rel);
      assert.match(text, /oa-spring-indicator/, `${rel} 分段滑块指示器必须声明 oa-spring-indicator`);
    }
  });

  it("AI 侧栏桌面版与 Base 工具浮层支持 data-state=\"closed\" 155ms 退场生命周期", () => {
    const panel = read("src/components/ai-studio/studio-panel.tsx");
    assert.match(panel, /useAnimatedPresence/);
    assert.match(panel, /data-state=\{desktopPresence\.state\}/);

    const ws = read("src/components/base/base-workspace.tsx");
    assert.match(ws, /useAnimatedPresence/);
    assert.match(ws, /data-state=\{presence\.state\}/);
  });

  it("AI 卡片风险/状态圆点统一 7px 去框，待拍板列表无双层灰框叠套，且倒计时避免 SSR Date.now() 水合差异", () => {
    const actionCard = read("src/components/ai/action-card.tsx");
    const planCard = read("src/components/ai/plan-card.tsx");
    const activityPanel = read("src/components/ai-studio/center/activity-panel.tsx");
    const inboxPanel = read("src/components/ai-studio/center/inbox-panel.tsx");

    assert.doesNotMatch(actionCard, /size-\[6px\]|size-\[5\.5px\]|size-\[5px\]/);
    assert.doesNotMatch(planCard, /size-\[6px\]|size-\[5\.5px\]|size-\[5px\]/);
    assert.doesNotMatch(activityPanel, /useState\(\(\)\s*=>\s*Date\.now\(\)\)/);
    assert.doesNotMatch(actionCard, /useState\(\(\)\s*=>\s*Date\.now\(\)\)/);
    assert.doesNotMatch(planCard, /useState\(\(\)\s*=>\s*Date\.now\(\)\)/);

    const articleLine = inboxPanel.match(/<article[\s\S]*?data-inbox-item/);
    assert.ok(articleLine, "inbox-panel.tsx 缺少 article[data-inbox-item]");
    assert.doesNotMatch(articleLine[0], /border-line|bg-panel-soft/, "待拍板条目外层不得再套灰底细框容器");
  });

  it("任务抽屉与交付物版本号显式启用 tabular-nums", () => {
    const drawer = read("src/components/pms/task-drawer.tsx");
    const deliv = read("src/components/base/cells/deliverable-cell.tsx");
    const codeBtn = drawer.match(/data-task-code=[\s\S]*?<\/button>/);
    assert.ok(codeBtn && /tabular-nums/.test(codeBtn[0]), "task-drawer.tsx 任务编号按钮必须包含 tabular-nums");
    assert.match(drawer, /创建时间[\s\S]{0,160}tabular-nums/);
    const verBtn = deliv.match(/data-deliverable-version=[\s\S]*?<\/button>/);
    assert.ok(verBtn && /tabular-nums/.test(verBtn[0]), "deliverable-cell.tsx 版本徽标按钮必须包含 tabular-nums");
  });
});

describe("玻璃表面与选中态", () => {
  const css = declarations(read("src/app/globals.css"));
  const component = (name: string) => read(`src/components/${name}.tsx`);

  it("抽屉、弹层和底部操作表跟随画布，含挂在 body 上的 Portal", () => {
    const paper = css.filter((d) => d.property === "--glass-paper");
    assert.deepEqual(paper.map((d) => d.value.replace(/\s/g, "")), ["rgba(255,255,255,.78)", "rgba(255,255,255,.91)"]);
    assert.match(paper[1].selector, /^(?:body|:root):has\(.*data-custom/);
    for (const surface of [".oa-paper", ".oa-drawer-right", ".oa-pop-panel", ".oa-sheet-bottom"]) {
      const rules = css.filter((d) => d.selector.split(", ").includes(surface));
      assert.ok(rules.some((d) => d.property === "background-color" && d.value === "var(--glass-paper)"), surface);
      assert.ok(rules.some((d) => d.property === "backdrop-filter" && d.value.includes("blur(22px)")), surface);
    }
  });

  it("bg-active 使用半透明 Token，不能被无层实底覆盖", () => {
    assert.ok(css.some((d) => d.property === "--color-active" && /rgba\(.*?,\s*0?\.\d+\)/.test(d.value)));
    for (const d of css.filter((d) => /\.bg-active\b/.test(d.selector) && /^background/.test(d.property))) {
      assert.equal(d.value, "var(--color-active)");
    }
  });

  it("外壳和 AI 侧栏不垫实色，手机 AI 从底部进场", () => {
    assert.ok(!read("src/app/(app)/layout.tsx").includes("bg-sidebar"));
    for (const name of ["shell/app-rail", "desktop/desktop-topbar", "ai-studio/studio-panel"]) {
      assert.ok(!component(name).includes("bg-sidebar"), name);
    }
    assert.match(component("ai-studio/studio-panel"), /oa-sheet-bottom[^"]*"\s+data-ai-studio="sheet"/);
    assert.match(component("mobile/mobile-tab-bar"), /oa-rail/);
  });

  it("左右栏展开、收起及 IM 弹层使用统一玻璃类", () => {
    const panel = component("shell/context-panel");
    assert.equal(panel.match(/\boa-context\b/g)?.length, 2);
    assert.doesNotMatch(panel, /bg-panel-soft|bg-sidebar/);
    assert.match(panel, /max-md:bg-canvas/);
    for (const name of ["im/thread-drawer", "im/search-drawer", "im/chat-view"]) {
      const aside = component(name).match(/<aside[^>]+>/)?.[0] ?? "";
      assert.match(aside, /oa-drawer-right/, name);
      assert.doesNotMatch(aside, /bg-sidebar|bg-canvas/, name);
      assert.ok(component(name).includes("oa-context"), name);
    }
  });

  it("浅色计数徽标及子元素不用白字", () => {
    for (const file of walkFiles(path.resolve(ROOT, "src"), new Set([".tsx"]))) {
      const source = fs.readFileSync(file, "utf8");
      if (!source.includes("oa-obsidian-badge")) continue;
      for (const match of source.matchAll(/<[^<>]*oa-obsidian-badge[^<>]*>[^<]*(?:<span[^>]*>)?/g)) {
        assert.doesNotMatch(match[0], /text-white\b/, file);
      }
    }
    assert.doesNotMatch(component("ui/common").split("export function FilterPillLabel")[1].split("\n}")[0], /text-white/);
  });
});

describe("v3-B 桌面悬浮玻璃布局", () => {
  const css = read("src/app/globals.css");
  const rail = read("src/components/shell/app-rail.tsx");

  it("导航岛保留四周间距，画布高度扣除上下间距和两条边框", () => {
    assert.match(rail, /oa-rail oa-floating-rail[^"]*overflow-hidden[^"]*\bborder\b/);
    assert.match(css, /--frame-gap: 10px/);
    assert.match(css, /--frame-inset: calc\(var\(--frame-top\) \+ var\(--frame-gap\) \+ 2px\)/);
    assert.match(css, /\.oa-floating-rail\s*\{[^}]*margin: var\(--frame-top\)[^}]*box-shadow: var\(--glass-shadow\)/);
  });

  it("三岛与主弹窗使用统一 20px 圆角", () => {
    assert.match(css, /--radius: 20px/);
    const rules = declarations(css);
    for (const selector of [".oa-floating-rail", ".oa-paper", ".oa-studio-panel", ".oa-pop-panel"]) {
      assert.ok(rules.some((d) => d.selector.split(", ").includes(selector) && d.property === "border-radius" && d.value === "var(--radius)"), selector);
    }
    assert.match(read("src/components/ai-studio/studio-panel.tsx"), /oa-drawer-right oa-studio-panel/);
  });

  it("主导航、模块、设置及网页选中项使用白色玻璃高光和内描边", () => {
    assert.match(css, /--glass-selected: rgba\(255, 255, 255, \.72\)/);
    assert.match(css, /\.oa-nav-selected\s*\{[^}]*background: var\(--glass-selected\)[^}]*inset 0 0 0 1px rgba\(38, 42, 48, \.08\)/);
    for (const name of ["shell/app-rail", "shell/module-nav", "settings/settings-nav", "browser/rail-web-section"]) {
      assert.ok(read(`src/components/${name}.tsx`).includes("oa-nav-selected"), name);
    }
  });
});

describe("桌面透明顶栏和三岛对齐", () => {
  const layout = read("src/app/(app)/layout.tsx");
  const css = read("src/app/globals.css");

  it("顶栏横跨窗口，空白可拖动，只有控件使用玻璃", () => {
    const bar = read("src/components/desktop/desktop-topbar.tsx");
    const header = bar.match(/<header[^>]*>/)?.[0] ?? "";
    assert.match(header, /data-tauri-drag-region/);
    assert.match(header, /inset-x-0/);
    assert.match(header, /bg-transparent/);
    assert.doesNotMatch(header, /oa-rail|border-|--rail-w/);
    assert.match(bar, /pr-\[146px\]/);
    assert.match(bar, /openCommandPalette\(\)/);
  });

  it("仅外壳留出顶栏高度，三岛共用顶部间距，内容高度扣除两条边框", () => {
    assert.match(layout, /pt-\(--titlebar-h\)/);
    assert.match(layout, /--titlebar-h:40px;--frame-top:4px/);
    assert.match(css, /--frame-top: var\(--frame-gap\)/);
    assert.match(css, /\.oa-floating-rail\s*\{[^}]*margin: var\(--frame-top\) var\(--frame-gap\) var\(--frame-gap\)/);
    for (const file of ["browser/browser-workspace", "ai-studio/studio-panel"]) {
      const source = read(`src/components/${file}.tsx`);
      assert.ok(source.includes("pt-(--frame-top)"), file);
      assert.ok(!source.includes("mt-[var(--titlebar-h)]"), file);
    }
  });
});
