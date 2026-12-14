// Bot 基座/模型切换器：静态源码断言（接线、数据属性、设计红线）+ 挂载点。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const root = path.resolve(__dirname, "../..");
const component = readFileSync(path.join(root, "src/components/orca/chat/bot-model-switcher.tsx"), "utf8");
const composer = readFileSync(path.join(root, "src/components/orca/chat/chat-composer.tsx"), "utf8");

describe("BotModelSwitcher 接线与设计红线", () => {
  it("数据属性齐全", () => {
    assert.ok(component.includes('data-orca-bot-model-switcher'), "缺少容器属性");
    assert.ok(component.includes('data-orca-bot-model-chip="agent"'));
    assert.ok(component.includes('data-orca-bot-model-chip="model"'));
    assert.ok(component.includes('data-orca-bot-model-chip="effort"'));
    assert.ok(component.includes("data-orca-bot-model-status"));
  });

  it("realtime 订阅 orca.bot.model 与 orca.bot.revoked", () => {
    assert.ok(component.includes("subscribeRealtime"), "必须使用 subscribeRealtime");
    assert.ok(component.includes("ORCA_BOT_MODEL_EVENT"), "必须使用 ORCA_BOT_MODEL_EVENT 常量");
    assert.ok(component.includes('"orca.bot.revoked"'), "必须监听撤权事件");
  });

  it("调用 switchOrcaBotModelAction 并走 useAction", () => {
    assert.ok(component.includes("switchOrcaBotModelAction"));
    assert.ok(component.includes("useAction"));
    assert.ok(component.includes("nextBotModelSelection"), "选择推导必须走纯函数");
    assert.ok(component.includes("describeBotModelSwitcher"), "视图模型必须走纯函数");
  });

  it("可访问性：aria-label 与 aria-live", () => {
    assert.ok(component.includes('aria-label="切换基座"'));
    assert.ok(component.includes('aria-label="切换模型"'));
    assert.ok(component.includes('aria-label="切换思考强度"'));
    assert.ok(component.includes('aria-live="polite"'));
  });

  it("设计红线：无 backdrop-blur / 无硬编码白色 / 无 emoji / lucide 图标", () => {
    assert.ok(!component.includes("backdrop-blur"), "禁止毛玻璃");
    assert.ok(!/#fff|#FFFFFF|#ffffff/.test(component), "禁止硬编码白色");
    // 排除 CJK / 标点后的可见 emoji 区段
    assert.ok(!/[←-⇿⌀-➿⬀-⯿️\u{1F000}-\u{1FAFF}]/u.test(component), "禁止 emoji");
    for (const icon of ["Cpu", "Box", "Gauge", "ChevronDown"]) {
      assert.ok(component.includes(icon), `缺少 ${icon} 图标`);
    }
    assert.ok(component.includes('from "lucide-react"'), "图标必须来自 lucide-react");
  });

  it("token 化样式：ink / line / oa-row-hover / font-mono", () => {
    for (const token of ["text-ink-2", "text-ink-4", "border-line", "oa-row-hover", "font-mono"]) {
      assert.ok(component.includes(token), `缺少 ${token}`);
    }
    assert.ok(component.includes("max-h-64 overflow-y-auto"), "菜单必须限高滚动");
    assert.ok(component.includes("max-w-[11rem]"), "芯片必须限宽");
  });

  it("移动端 Popover + 原生 Select，宽度不溢出", () => {
    assert.ok(component.includes("Popover"), "移动端必须走 Popover");
    assert.ok(component.includes("Select"), "移动端必须原生 Select");
    assert.ok(component.includes("calc(100vw-2rem)"), "移动端宽度必须受限");
    assert.ok(component.includes("sm:hidden"), "移动端变体必须 sm 隐藏");
    assert.ok(component.includes("hidden sm:inline-flex") || component.includes("sm:inline-flex"), "桌面变体必须 sm 以下隐藏");
  });

  it("无权限 / 撤权静默消失，无错误 UI", () => {
    assert.ok(component.includes("setGone(true)"), "403/404/撤权必须静默消失");
    assert.ok(!component.includes("toast.error"), "组件内不得自行弹错（useAction 统一处理）");
  });
});

describe("ChatComposer 挂载点", () => {
  it("底部工具行左侧挂载且仅 bot_chat 可写会话", () => {
    assert.ok(composer.includes('import { BotModelSwitcher } from "./bot-model-switcher"'));
    assert.ok(composer.includes("<BotModelSwitcher botId="), "必须挂载 BotModelSwitcher");
    assert.ok(composer.includes('detail.sessionKind === "bot_chat"'), "仅 Bot 会话渲染");
    assert.ok(composer.includes("detail.botId ? <BotModelSwitcher botId={detail.botId} />"), "只认会话自身的 botId（脱敏为空时不渲染）");
    assert.ok(!composer.includes("bots[0]"), "绝不回退到候选列表里的其他 Bot");
  });

  it("工具行可换行且不溢出；快捷键提示移动端隐藏", () => {
    assert.ok(composer.includes("flex flex-wrap items-center justify-between"), "工具行必须 flex-wrap");
    assert.ok(composer.includes("min-w-0"), "工具行必须 min-w-0");
    const hint = composer.match(/hidden text-\[11px\] text-ink-4 sm:inline/);
    assert.ok(hint, "快捷键提示必须 sm 以下隐藏");
  });
});
