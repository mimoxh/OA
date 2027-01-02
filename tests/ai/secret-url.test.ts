process.env.AUTH_SECRET = "test-secret-for-ai-unit-tests-0123456789abcdef";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decryptApiKey, encryptApiKey, maskApiKey, maskStoredApiKey } from "@/lib/ai/secret";
import { aiEndpoint, assertAiUrlAllowed, isLinkLocalAddress, normalizeAiBaseUrl, validateAiUrl } from "@/lib/ai/url";
import {
  defaultHermesDashboardUrl,
  hermesProfileBaseUrl,
  hermesProfileConfigDir,
  hermesProfilePrefix,
  hermesSessionHeaders,
  hermesSessionKey,
  validateHermesProfileName,
} from "@/lib/ai/hermes";
import { agentAuditDetail, normalizeModelList, providerAuditDetail } from "@/lib/ai/shared";
import { botKindOf } from "@/lib/bots/bots-shared";

// 测试用占位 Key：运行时拼接，不含任何真实服务商前缀
const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");

describe("API Key 加密与脱敏", () => {
  it("AES-GCM 加密：密文不含明文、每次随机、可解密还原", () => {
    const key = fakeKey("WXYZ");
    const a = encryptApiKey(key);
    const b = encryptApiKey(key);
    assert.notEqual(a, b);
    assert.ok(!a.includes(key) && !a.includes("WXYZ"));
    assert.equal(decryptApiKey(a), key);
    assert.equal(decryptApiKey(null), null);
  });

  it("脱敏只显示末 4 位：已配置 (••••xxxx)；短 Key 不泄露任何字符", () => {
    assert.equal(maskApiKey(fakeKey("WXYZ")), "已配置 (••••WXYZ)");
    assert.equal(maskApiKey("short"), "已配置 (••••)");
    assert.equal(maskApiKey(""), null);
    assert.equal(maskStoredApiKey(encryptApiKey(fakeKey("abcd"))), "已配置 (••••abcd)");
    assert.equal(maskStoredApiKey(null), null);
  });

  it("AUTH_SECRET 变更后无法解密时提示重新填写，而不是抛错或泄露密文", () => {
    const cipher = encryptApiKey(fakeKey("1234"));
    const prev = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = "another-secret-for-rotation-test-0123456789";
    try {
      assert.equal(maskStoredApiKey(cipher), "已配置（无法解密，请重新填写）");
    } finally {
      process.env.AUTH_SECRET = prev;
    }
  });
});

describe("服务地址规范化与 SSRF 防护", () => {
  it("去掉末尾斜杠与 /v1，保留子路径", () => {
    assert.equal(normalizeAiBaseUrl(" http://10.0.0.5:8642/v1/ "), "http://10.0.0.5:8642");
    assert.equal(normalizeAiBaseUrl("http://10.0.0.5:8642"), "http://10.0.0.5:8642");
    assert.equal(normalizeAiBaseUrl("https://api.example.com/openai/v1?x=1"), "https://api.example.com/openai");
    assert.equal(aiEndpoint("http://h:8642/v1", "/v1/chat/completions"), "http://h:8642/v1/chat/completions");
    assert.throws(() => normalizeAiBaseUrl("ftp://h"), /http 或 https/);
    assert.throws(() => normalizeAiBaseUrl("http://u:p@h"), /账号密码/);
    assert.throws(() => normalizeAiBaseUrl("not a url"), /格式不正确/);
  });

  it("允许内网时放行 127.0.0.1 / 192.168.x / 10.x（Hermes 同机部署）", () => {
    for (const u of ["http://127.0.0.1:8642", "http://192.168.1.10:8642", "http://10.0.0.5:8642"]) {
      assert.equal(validateAiUrl(u, { allowPrivate: true }), u);
    }
  });

  it("不允许内网时拦截内网字面量地址", () => {
    assert.throws(() => validateAiUrl("http://127.0.0.1:8642", { allowPrivate: false }), /允许内网地址|内网|环回|私有/);
    assert.throws(() => validateAiUrl("http://192.168.1.10", { allowPrivate: false }));
    assert.throws(
      () => validateAiUrl("http://127.0.0.1:8642", { allowPrivate: false }),
      (e: Error) => e.message.startsWith("服务地址不能指向") && e.message.includes("勾选「允许内网地址」") && !e.message.includes("WEBHOOK_ALLOW_PRIVATE_NETWORK"),
    );
  });

  it("云元数据与链路本地地址即使允许内网也始终拦截", () => {
    for (const u of ["http://169.254.169.254/latest/meta-data", "http://169.254.10.1:8642", "http://[fe80::1]:8642", "http://[::ffff:169.254.169.254]/"]) {
      assert.throws(() => validateAiUrl(u, { allowPrivate: true }), /不能指向|元数据|链路本地|拦截/, u);
    }
    assert.ok(isLinkLocalAddress("169.254.169.254"));
    assert.ok(isLinkLocalAddress("fe80::abcd"));
    assert.ok(!isLinkLocalAddress("10.0.0.1"));
  });

  it("域名解析到元数据地址时拦截；解析到内网地址仅在允许内网时放行", async () => {
    const meta = async () => [{ address: "169.254.169.254", family: 4 }];
    const lan = async () => [{ address: "192.168.1.20", family: 4 }];
    await assert.rejects(assertAiUrlAllowed("http://evil.example.com", { allowPrivate: true, resolve: meta }), /元数据|链路本地/);
    await assert.rejects(assertAiUrlAllowed("http://lan.example.com", { allowPrivate: false, resolve: lan }), /内网/);
    await assertAiUrlAllowed("http://lan.example.com", { allowPrivate: true, resolve: lan });
  });
});

describe("Hermes 会话键与其他纯函数", () => {
  it("会话键按 profile × 会话 × 机器人 × 代次 区分", () => {
    assert.equal(hermesSessionKey("default", "c1", "b1", 1), "oa:default:c1:b1:e1");
    assert.notEqual(hermesSessionKey("default", "c1", "b1", 1), hermesSessionKey("default", "c1", "b1", 2));
    // 同一会话在不同 profile 下必须是不同的 Hermes session：记忆各自独立
    assert.notEqual(hermesSessionKey("default", "c1", "b1", 1), hermesSessionKey("research", "c1", "b1", 1));
    // 同一 profile 下的两个助手也各自一条
    assert.notEqual(hermesSessionKey("research", "c1", "b1", 1), hermesSessionKey("research", "c1", "b2", 1));
    assert.deepEqual(hermesSessionHeaders("research", "c1", "b1", 3), {
      "X-Hermes-Session-Key": "oa:research:c1:b1:e3",
      "X-Hermes-Session-Id": "oa:research:c1:b1:e3",
    });
    assert.ok(hermesSessionKey("x".repeat(40), "c".repeat(40), "b".repeat(40), 1).length <= 256);
  });

  it("profile 路由：默认 profile 走根路径，其他拼 /p/<name>/；可覆盖为独立端口", () => {
    assert.equal(hermesProfilePrefix("default"), "");
    assert.equal(hermesProfilePrefix("research"), "/p/research");
    assert.equal(hermesProfileBaseUrl("http://192.168.1.10:8642/", { name: "default" }), "http://192.168.1.10:8642");
    assert.equal(hermesProfileBaseUrl("http://192.168.1.10:8642", { name: "research" }), "http://192.168.1.10:8642/p/research");
    assert.equal(
      hermesProfileBaseUrl("http://192.168.1.10:8642", { name: "legacy", baseUrlOverride: "http://192.168.1.10:8643/v1" }),
      "http://192.168.1.10:8643/v1",
      "旧式独立端口的 profile 用它自己的地址",
    );
    assert.equal(hermesProfileConfigDir("default"), "~/.hermes/");
    assert.equal(hermesProfileConfigDir("research"), "~/.hermes/profiles/research/");
    assert.equal(defaultHermesDashboardUrl("http://192.168.1.10:8642"), "http://192.168.1.10:9119");
    assert.equal(defaultHermesDashboardUrl("https://hermes.example.com:9119"), "https://hermes.example.com:9119");
    assert.equal(defaultHermesDashboardUrl("not a url"), null);
  });

  it("profile 名规范化：小写、限字符集；hermes 是默认 profile 的别名，不能占用", () => {
    assert.equal(validateHermesProfileName("  Research "), "research");
    assert.throws(() => validateHermesProfileName(""), /请填写/);
    assert.throws(() => validateHermesProfileName("has space"), /只能用/);
    assert.throws(() => validateHermesProfileName("-x"), /只能用/);
    assert.throws(() => validateHermesProfileName("研究"), /只能用/);
    assert.throws(() => validateHermesProfileName("hermes"), /别名/);
  });

  it("机器人类型标识：Hermes / 内置 AI / Webhook / 已删除", () => {
    const none = { webhookConnector: null, aiAgent: null };
    assert.equal(botKindOf({ isBot: false, ...none }), null);
    assert.equal(botKindOf({ isBot: true, ...none, aiAgent: { provider: { kind: "HERMES" } } }), "hermes");
    assert.equal(botKindOf({ isBot: true, ...none, aiAgent: { provider: { kind: "OPENAI_COMPATIBLE" } } }), "ai");
    assert.equal(botKindOf({ isBot: true, ...none, webhookConnector: {} }), "webhook");
    assert.equal(botKindOf({ isBot: true, ...none }), "deleted");
  });

  it("审计日志不记录个人服务 / 私有 Agent 的名称（管理员可查看审计日志）", () => {
    assert.equal(providerAuditDetail({ name: "张三的私人 Key", scope: "PERSONAL" }), "个人模型服务");
    assert.equal(providerAuditDetail({ name: "团队 Hermes", scope: "SYSTEM" }), "团队 Hermes（系统）");
    assert.equal(agentAuditDetail("张三的私人助手", "PRIVATE"), "私有 Agent");
    assert.equal(agentAuditDetail("Hermes 助手", "ALL"), "Hermes 助手（全员可用）");
    assert.equal(agentAuditDetail("财务助手", "ROLES"), "财务助手（指定角色）");
  });

  it("模型列表规范化：拆分、去空白、去重", () => {
    assert.deepEqual(normalizeModelList(["a, b\n a", " c "]), ["a", "b", "c"]);
  });
});
