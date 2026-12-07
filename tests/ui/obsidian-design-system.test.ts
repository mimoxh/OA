import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button } from "@/components/ui/button";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Avatar, resolveMorandiColor } from "@/components/ui/avatar";
import { Switch } from "@/components/oa/switch";
import { SpotlightSurface } from "@/components/ui/spotlight";

const ROOT = process.cwd();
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

describe("曜石冷银设计系统治理与静态红线", () => {
  it("仓库内已固化 AI 可读设计规范，并显式禁止 @astryxdesign/*", () => {
    const doc = read("docs/OA_DESIGN_SYSTEM.md");
    const agents = read("AGENTS.md");
    const pkg = read("package.json");

    assert.match(doc, /曜石冷银/);
    assert.match(doc, /@astryxdesign/);
    assert.match(doc, /--surface-app/);
    assert.match(doc, /--ease-expressive/);

    assert.match(agents, /<!-- OA-DESIGN:START -->/);
    assert.match(agents, /<!-- OA-DESIGN:END -->/);
    assert.match(agents, /严禁运行 `astryx init` 或安装\/引入 `@astryxdesign\/\*`/);

    assert.doesNotMatch(pkg, /@astryxdesign/);
  });

  it("globals.css 完整定义曜石冷银 Token、五档时长、四条物理曲线与减动效降级", () => {
    const css = read("src/app/globals.css");
    const requiredTokens = [
      "--surface-app:",
      "--surface-panel:",
      "--surface-panel-soft:",
      "--surface-sunken:",
      "--ink-1:",
      "--ink-2:",
      "--ink-3:",
      "--ink-4:",
      "--brand:",
      "--obsidian-surface:",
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

  it("src/ 全量源码满足零毛玻璃、零衬线字体、零外部 Google Fonts 与零 @astryxdesign 引入", () => {
    const files = walkFiles(path.resolve(ROOT, "src"), new Set([".ts", ".tsx", ".css"]));
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);
      assert.doesNotMatch(text, /\bbackdrop-blur\b|backdrop-filter\s*:/, `${rel} 不得使用毛玻璃 backdrop-blur/backdrop-filter`);
      assert.doesNotMatch(text, /\bfont-serif\b/, `${rel} 不得使用衬线 font-serif`);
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

describe("曜石冷银精工基础组件渲染契约", () => {
  it("Button 主操作使用曜石镜面样式，默认按钮使用纯白键帽样式", () => {
    const primaryHtml = renderToStaticMarkup(createElement(Button, { variant: "primary" }, "新建任务"));
    const defaultHtml = renderToStaticMarkup(createElement(Button, { variant: "default" }, "筛选"));
    assert.match(primaryHtml, /oa-btn-obsidian/);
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
