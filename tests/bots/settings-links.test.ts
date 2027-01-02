// 「我的机器人」的地址规则与站内链接（纯函数 + 源码扫描，规格 P3）：站内不再有任何地方指向已重定向的旧页面
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { agentDraftUrl, GUIDE_ADD_HERMES_URL, GUIDE_ADD_PROVIDER_URL } from "@/components/settings/ai-agent-guide";
import { AI_SERVICES_URL, aiServiceTab, botSettingsHref, legacyAgentsTabTarget, parseBotSettingsQuery } from "@/lib/bots/settings-shared";
import { TRUST_SETTINGS_HREF } from "@/lib/inbox/shared";

const root = path.resolve(__dirname, "../..");
const queryOf = (href: string) => Object.fromEntries(new URL(href, "http://oa.test").searchParams);

describe("我的机器人的地址", () => {
  it("生成的地址都能被页面解析回同样的参数", () => {
    const empty = { kind: null, create: null, provider: null, bot: null, tab: null };
    assert.deepEqual(parseBotSettingsQuery(queryOf(botSettingsHref())), empty);
    assert.deepEqual(parseBotSettingsQuery(queryOf(botSettingsHref({ kind: "webhook", bot: "b 1&x", tab: "logs" }))), { ...empty, kind: "webhook", bot: "b 1&x", tab: "logs" });
    assert.deepEqual(parseBotSettingsQuery(queryOf(agentDraftUrl("p/1"))), { ...empty, create: "ai", provider: "p/1" });
  });

  it("未知或重复的参数一律忽略", () => {
    assert.deepEqual(parseBotSettingsQuery({ kind: "slack", new: "orca", tab: "toString", bot: ["a", "b"], provider: "" }), { kind: null, create: null, provider: null, bot: null, tab: null });
    assert.equal(legacyAgentsTabTarget({ new: "provider", provider: "p1" }), "/settings/bots?kind=ai");
  });

  it("AI 模型服务的入口与新建引导都落在保留的页签上，不会再被重定向", () => {
    assert.equal(aiServiceTab(queryOf(AI_SERVICES_URL)), "providers");
    assert.equal(aiServiceTab(queryOf(GUIDE_ADD_PROVIDER_URL)), "providers");
    assert.equal(aiServiceTab(queryOf(GUIDE_ADD_HERMES_URL)), "hermes");
    assert.equal(aiServiceTab(queryOf(TRUST_SETTINGS_HREF)), "trust");
  });
});

describe("站内没有指向旧页面的链接", () => {
  const files = ["src", "mobile", "desktop", "server"].flatMap((dir) =>
    fs
      .readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
      .filter((f) => /\.(tsx?|mjs|js|json|kt|java|html)$/.test(f) && !/(^|[\\/])(node_modules|generated|build|dist|\.next)[\\/]/.test(f))
      .map((f) => path.join(dir, f)),
  );
  // 路径后面必须是引号 / 查询 / 锚点：排除 @/app/(app)/settings/ai/actions 这类模块路径与 PageProps 的路由键
  const LEGACY = /(?<![\w)])\/settings\/(?:webhooks|ai)(?=["'`?#])[^"'`\s]*/g;

  it("只剩带有效页签的 /settings/ai 链接，以及 AI 模型服务自己的刷新路径与路由类型", () => {
    assert.ok(files.length > 500, "扫描范围");
    const bad = files.flatMap((f) =>
      fs
        .readFileSync(path.join(root, f), "utf8")
        .split("\n")
        .flatMap((line) => {
          if (/revalidatePath\("\/settings\/ai"\)|PageProps<"\/settings\/ai">/.test(line)) return [];
          return [...line.matchAll(LEGACY)].map((m) => m[0]).filter((href) => !(href.startsWith("/settings/ai") && aiServiceTab(queryOf(href)))).map((href) => `${f}: ${href}`);
        }),
    );
    assert.deepEqual(bad, []);
  });
});
