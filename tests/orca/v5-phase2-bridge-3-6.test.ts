// v5 Phase2 · Bridge 3.6.0：基座/模型目录严格脱敏、bot.set_model 指令、能力探测。
// 全程假 runOrca / exec（记录 argv 数组），绝不触碰真实 Orca CLI、网络与宿主机路径。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  BRIDGE_VERSION,
  buildV3Payload,
  collectLocalInventory,
  detectBotSetCapability,
  executeBotSetModel,
  isSafeAgentId,
  isSafeEffort,
  isSafeModelId,
  resetBotSetCapabilityCache,
  runCommandsOnce,
  sanitizeAgentCatalogEntry,
  validateBotSetModelPayload,
} from "../../scripts/orca/oa-orca-bridge.mjs";
import { MIN_BOT_SET_MODEL_BRIDGE_VERSION } from "../../src/lib/orca/bot-model-shared";
import { isBridgeVersionAtLeast } from "../../src/lib/orca/v3/decision";

type ExecResult = { ok: boolean; stdout?: string; stderr?: string; error?: string };
const okJson = (result: unknown): ExecResult => ({ ok: true, stdout: JSON.stringify({ ok: true, result }) });

type Handler = (args: string[]) => ExecResult | null | undefined;

/** 记录 argv 数组的假 exec：script 按 args 返回结果，未命中默认 CLI 失败。 */
function fakeExec(script: Handler) {
  const argvLog: string[][] = [];
  const exec = async (_bin: string, args: string[]) => {
    argvLog.push([...args]);
    return script(args) ?? { ok: false, error: "unexpected" };
  };
  return { exec: exec as never, argvLog };
}

const key = (args: string[]) => args.join(" ");

/** inventory 采集所需全部只读命令的最小空响应；agentContext / agentInstalled / agentModels / botList 可覆盖。 */
function inventoryScript(overrides: {
  agentContext?: ExecResult;
  agentInstalled?: unknown;
  agentModels?: Record<string, unknown>;
  botList?: unknown;
}): Handler {
  return (args) => {
    const j = key(args);
    if (j.startsWith("agent-context")) return overrides.agentContext ?? okJson({ schemaVersion: 1, commands: [] });
    if (j.startsWith("agent installed")) return okJson({ agents: overrides.agentInstalled ?? [] });
    if (j.startsWith("agent models")) {
      const ai = args.indexOf("--agent");
      const agentId = ai >= 0 ? args[ai + 1] : "";
      return okJson({ models: (overrides.agentModels ?? {})[agentId] ?? [] });
    }
    if (j.startsWith("bot list")) return okJson({ bots: overrides.botList ?? [] });
    if (j.startsWith("worktree ps")) return okJson({ installationId: "inst-t", worktrees: [] });
    if (j.startsWith("worktree list")) return okJson({ worktrees: [] });
    if (j.startsWith("project setups")) return okJson({ setups: [] });
    if (j.startsWith("repo list")) return okJson({ repos: [] });
    if (j.startsWith("automations list")) return okJson({ automations: [] });
    if (j.startsWith("orchestration run-list")) return okJson({ runs: [], page: { hasMore: false } });
    if (j.startsWith("orchestration worker-list")) return okJson({ workers: [], page: { hasMore: false } });
    if (j.startsWith("account list")) return okJson({});
    if (j.startsWith("ports")) return okJson({ ports: [] });
    if (j.startsWith("status")) return okJson({ version: "1.4.294" });
    return undefined;
  };
}

async function collectInventory(script: Handler, deps: Record<string, unknown> = {}) {
  const { exec, argvLog } = fakeExec(script);
  const sections = await collectLocalInventory({
    orcaBin: "orca",
    exec,
    stateCache: {},
    collectLocalGitInfo: async () => ({ remotes: [], branches: [], unpushedBranches: [], rootCommits: [], recentCommits: [], dirtyCount: 0, dirExists: false }),
    ...deps,
  });
  return { sections, argvLog };
}

const tmpDirs: string[] = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
function mkTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-bridge36-test-"));
  tmpDirs.push(dir);
  return dir;
}

describe("Bridge 3.6.0 · 版本", () => {
  it("BRIDGE_VERSION / MIN_BOT_SET_MODEL_BRIDGE_VERSION / isBridgeVersionAtLeast", () => {
    assert.equal(BRIDGE_VERSION, "3.7.1");
    assert.equal(MIN_BOT_SET_MODEL_BRIDGE_VERSION, "3.6.0");
    assert.equal(isBridgeVersionAtLeast(BRIDGE_VERSION, MIN_BOT_SET_MODEL_BRIDGE_VERSION), true);
    assert.equal(isBridgeVersionAtLeast("3.6.0", "3.6.0"), true);
    assert.equal(isBridgeVersionAtLeast("3.5.4", "3.6.0"), false);
  });
});

describe("Bridge 3.6.0 · 目录严格脱敏（inventory）", () => {
  it("毒化 id / 标签 / 路径 / 额外键绝不出本机", async () => {
    const token = "Bearer " + "a".repeat(40);
    const email = "dev" + "@" + "corp.example";
    const posixHome = "/Users/" + "someone" + "/agents";
    const winHome = "C:\\Users\\someone\\cfg";
    const installed = [
      { id: "--evil", name: "evil" },
      { id: "has space", name: "spaced" },
      { id: "claude", name: posixHome, default: true },
      { id: "codex", name: winHome },
      { id: "mimo", name: "Mimo 助手" },
    ];
    const poisonedModels: Record<string, unknown> = {
      claude: [
        { id: "x; rm -rf /", label: "bad" },
        { id: "-m", label: "bad2" },
        { id: "opus", label: token, isDefault: true, efforts: [{ value: "high", label: "高" }, { value: "HIGH; id", label: "bad" }, "low"], defaultEffort: "high", description: posixHome, origin: "origin-x", fetchedAt: 1, resolvedModel: "rm", account: "acct" },
      ],
      codex: [
        { id: "gpt-6.2-sol", label: email, efforts: ["low"], defaultEffort: "low", description: "desc" },
      ],
      mimo: [
        { id: "mimo-v2.5-pro[1M]", label: "Mimo Pro", efforts: ["low", "high"], defaultEffort: "INVALID EFFORT" },
      ],
    };
    const { sections, argvLog } = await collectInventory(inventoryScript({ agentInstalled: installed, agentModels: poisonedModels as never }));
    const payload = buildV3Payload("inventory", sections);
    const serialized = JSON.stringify(payload);

    // 毒化 id 不出现；未校验 id 绝不进入 argv
    for (const bad of ["--evil", "has space", "x; rm -rf /"]) {
      assert.equal(serialized.includes(bad), false, `payload 不得包含 ${bad}`);
    }
    const modelsCalls = argvLog.filter((a) => a[0] === "agent" && a[1] === "models");
    const probedAgents = modelsCalls.map((a) => a[a.indexOf("--agent") + 1]);
    assert.deepEqual([...probedAgents].sort(), ["claude", "codex", "mimo"], "只为安全 id 探测 models");
    for (const call of argvLog) for (const el of call) {
      assert.ok(el !== "--evil" && el !== "has space", "未校验 id 绝不进入 argv");
    }

    // 令牌 / 邮箱 / 宿主路径 / description / 额外键绝不泄露
    for (const leak of [token, "a".repeat(40), email, posixHome, winHome, "someone", "origin-x", "resolvedModel", "acct"]) {
      assert.equal(serialized.includes(leak), false, `payload 不得包含 ${leak}`);
    }
    const agents = payload.instance.agents as Array<Record<string, unknown>>;
    assert.equal(agents.length, 1, "显式名称 / 标签不安全的基座与模型按零容忍整体丢弃");
    for (const a of agents) {
      assert.deepEqual(Object.keys(a).sort(), ["id", "isDefault", "models", "name"], "agent 只允许白名单键");
      for (const m of a.models as Array<Record<string, unknown>>) {
        assert.deepEqual(Object.keys(m).sort(), ["defaultEffort", "efforts", "id", "isDefault", "label"], "model 只允许白名单键");
      }
    }
    assert.equal(agents.some((a) => a.id === "claude"), false, "宿主路径基座名导致整个基座丢弃");
    assert.equal(agents.some((a) => a.id === "codex"), false, "邮箱模型标签导致该模型丢弃；无剩余安全模型的基座不再上传");
    const mimo = (agents.find((a) => a.id === "mimo")!.models as Array<Record<string, unknown>>)[0];
    assert.equal(mimo.label, "Mimo Pro", "干净标签原样保留");
    assert.equal(mimo.defaultEffort, null, "不合法 defaultEffort 置空");
  });

  it("sanitizeAgentCatalogEntry 单元：非法 id 直接 null，legacy v2 收集器共用同一实现", () => {
    assert.equal(sanitizeAgentCatalogEntry({ id: "--evil" }, []), null);
    assert.equal(sanitizeAgentCatalogEntry({ id: "a b" }, []), null);
    const entry = sanitizeAgentCatalogEntry({ id: "claude", name: "Claude", default: true }, [
      { id: "ok-model", label: "OK", isDefault: true, efforts: ["low", { value: "high", label: "高" }], defaultEffort: "low" },
    ])!;
    assert.deepEqual(entry, { id: "claude", name: "Claude", isDefault: true, models: [{ id: "ok-model", label: "OK", isDefault: true, efforts: ["low", { value: "high", label: "高" }], defaultEffort: "low" }] });
  });
});

describe("Bridge 3.6.0 · Bot 当前模型 / 档位采集", () => {
  function makeBotsRoot(entries: Array<{ dir: string; meta: Record<string, unknown> }>) {
    const root = mkTmpDir();
    for (const e of entries) {
      fs.mkdirSync(path.join(root, e.dir), { recursive: true });
      fs.writeFileSync(path.join(root, e.dir, "bot.json"), JSON.stringify(e.meta));
    }
    return root;
  }

  async function collectBots(botList: unknown[], botsRoot?: string) {
    const { sections } = await collectInventory(inventoryScript({ botList }), botsRoot ? { botsRoot } : {});
    return buildV3Payload("inventory", sections).bots as Array<Record<string, unknown>>;
  }

  it("bot list 自带 model/effort 时直接上报", async () => {
    const bots = await collectBots([{ id: "b-1", name: "助手", agent: "claude", model: "opus", effort: "high" }]);
    assert.equal(bots[0].model, "opus");
    assert.equal(bots[0].effort, "high");
  });

  it("bot list 缺失时回退读取 bot.json（只取 model/effort 两键）", async () => {
    const botsRoot = makeBotsRoot([{ dir: "b-2", meta: { id: "b-2", name: "助手乙", model: "gpt-6.2-sol", effort: "low", secret: "绝不读取的字段" } }]);
    const bots = await collectBots([{ id: "b-2", name: "助手乙", agent: "codex" }], botsRoot);
    assert.equal(bots[0].model, "gpt-6.2-sol");
    assert.equal(bots[0].effort, "low");
    assert.equal(JSON.stringify(bots).includes("绝不读取的字段"), false);
  });

  it("不安全的 model/effort / agent 不上报；完全无来源时省略键", async () => {
    const botsRoot = makeBotsRoot([{ dir: "b-3", meta: { id: "b-3", model: "x; rm -rf /", effort: "HIGH" } }]);
    const bots = await collectBots([
      { id: "b-3", name: "助手丙", agent: "--evil" },
      { id: "b-4", name: "助手丁", agent: "claude" },
    ], botsRoot);
    assert.equal("model" in bots[0], false, "不安全 model 省略");
    assert.equal("effort" in bots[0], false, "不安全 effort 省略");
    assert.equal(bots[0].agent, null, "不安全 agent 置 null");
    assert.equal("model" in bots[1], false, "无来源时省略 model 键");
    assert.equal("effort" in bots[1], false, "无来源时省略 effort 键");
    assert.equal(bots[1].agent, "claude");
  });
});

describe("Bridge 3.6.0 · bot set 能力探测", () => {
  function ctxResult(withBotSet: boolean) {
    return okJson({
      schemaVersion: 1,
      commands: withBotSet
        ? [{ command: "bot set", path: ["bot", "set"], flags: ["help", "json", "environment", "bot", "agent", "model", "effort"] }]
        : [{ command: "bot list", path: ["bot", "list"], flags: ["json"] }],
    });
  }

  it("agent-context 含 [bot,set] → supported:true 且 options 为交集", async () => {
    resetBotSetCapabilityCache();
    const { sections } = await collectInventory(inventoryScript({ agentContext: ctxResult(true) }));
    const payload = buildV3Payload("inventory", sections);
    const caps = (payload.instance as { capabilities?: { botSetModel: { supported: boolean; options: string[] } } }).capabilities;
    assert.equal(caps?.botSetModel.supported, true);
    assert.deepEqual(caps?.botSetModel.options, ["bot", "agent", "model", "effort"]);
  });

  it("agent-context 无 [bot,set] → supported:false", async () => {
    resetBotSetCapabilityCache();
    const { sections } = await collectInventory(inventoryScript({ agentContext: ctxResult(false) }));
    const payload = buildV3Payload("inventory", sections);
    const caps = (payload.instance as { capabilities?: { botSetModel: { supported: boolean; options: string[] } } }).capabilities;
    assert.equal(caps?.botSetModel.supported, false);
    assert.deepEqual((caps?.botSetModel as { options: string[] }).options, []);
  });

  it("agent-context 失败 → payload 省略 capabilities 键", async () => {
    resetBotSetCapabilityCache();
    const { sections } = await collectInventory(inventoryScript({ agentContext: { ok: false, error: "boom" } }));
    const payload = buildV3Payload("inventory", sections);
    assert.equal("capabilities" in payload.instance, false);
  });

  it("detectBotSetCapability 进程内缓存 10 分钟（结果复用，不重复调用 CLI）", async () => {
    resetBotSetCapabilityCache();
    let calls = 0;
    const runOrca = async () => {
      calls += 1;
      return { ok: true, result: { commands: [{ path: ["bot", "set"], flags: ["bot", "agent"] }] } };
    };
    const first = await detectBotSetCapability(runOrca as never, 1000);
    const second = await detectBotSetCapability(runOrca as never, 1000);
    assert.equal(calls, 1, "第二次命中缓存");
    assert.deepEqual(first, { supported: true, options: ["bot", "agent"] });
    assert.deepEqual(second, first);
    const forced = await detectBotSetCapability(runOrca as never, 1000, { forceRefresh: true });
    assert.equal(calls, 2, "forceRefresh 绕过缓存");
    assert.deepEqual(forced, first);
    resetBotSetCapabilityCache();
  });
});

describe("Bridge 3.6.0 · validateBotSetModelPayload", () => {
  const base = { orcaBotId: "bot-1" };
  it("合法负载", () => {
    assert.deepEqual(validateBotSetModelPayload({ ...base, agent: "codex", model: "gpt-6.2-sol", effort: "high" }), { orcaBotId: "bot-1", agent: "codex", model: "gpt-6.2-sol", effort: "high" });
    assert.deepEqual(validateBotSetModelPayload({ ...base, agent: "claude", model: "mimo-v2.5-pro[1M]" }), { orcaBotId: "bot-1", agent: "claude", model: "mimo-v2.5-pro[1M]", effort: null });
    assert.deepEqual(validateBotSetModelPayload({ ...base, agent: "claude" }), { orcaBotId: "bot-1", agent: "claude", model: null, effort: null });
    assert.deepEqual(validateBotSetModelPayload({ ...base, agent: "claude", model: "", effort: null }), { orcaBotId: "bot-1", agent: "claude", model: null, effort: null }, "空串归一为 null");
  });

  it("拒绝表（错误信息不回显完整恶意串）", () => {
    const badAgents: unknown[] = ["--model", "-x", "a b", "a\nb", "a\u0000b", "a;b", "$(id)", "`id`", "a|b", "../x", "", "a".repeat(81), 42, ["x"], { x: 1 }];
    for (const agent of badAgents) {
      assert.throws(() => validateBotSetModelPayload({ ...base, agent: agent as string }), /拒绝|不合法/, `agent ${JSON.stringify(agent)}`);
    }
    const badModels: unknown[] = ["-m", "--effort=max", "x y", "x\ty", "x\r\ny", "a//b", "a..b", "\"q\"", "x".repeat(161)];
    for (const model of badModels) {
      assert.throws(() => validateBotSetModelPayload({ ...base, agent: "codex", model: model as string }), /拒绝|不合法/, `model ${JSON.stringify(model)}`);
    }
    const badEfforts: unknown[] = ["HIGH", "-e", "max;rm", "a b", "x".repeat(25)];
    for (const effort of badEfforts) {
      assert.throws(() => validateBotSetModelPayload({ ...base, agent: "codex", model: "gpt-6.2-sol", effort: effort as string }), /拒绝|不合法/, `effort ${JSON.stringify(effort)}`);
    }
    assert.throws(() => validateBotSetModelPayload({ ...base, agent: "codex", effort: "high" }), /模型/, "effort 必须依附 model");
    for (const id of ["-abc", "a\nb", "a..b"]) {
      assert.throws(() => validateBotSetModelPayload({ orcaBotId: id, agent: "codex" }), /orcaBotId|不合法|拒绝/, `orcaBotId ${JSON.stringify(id)}`);
    }
    const longBad = "z".repeat(200) + " ";
    try {
      validateBotSetModelPayload({ ...base, agent: "codex", model: longBad });
      assert.fail("应当抛出");
    } catch (e) {
      const msg = (e as Error).message;
      assert.equal(msg.includes(longBad), false, "错误信息不得回显完整恶意串");
      assert.ok(msg.length < 200);
    }
  });

  it("isSafe* 纯函数", () => {
    assert.equal(isSafeAgentId("claude"), true);
    assert.equal(isSafeAgentId("--evil"), false);
    assert.equal(isSafeModelId("provider/id"), true);
    assert.equal(isSafeModelId("a..b"), false);
    assert.equal(isSafeModelId("a//b"), false);
    assert.equal(isSafeEffort("xhigh"), true);
    assert.equal(isSafeEffort("HIGH"), false);
  });
});

describe("Bridge 3.6.0 · executeBotSetModel", () => {
  type OrcaRes = { ok: boolean; result?: unknown; error?: string };
  const BOT = { id: "bot-1", name: "研发 助手", agent: "claude" };
  const MODELS = [{ id: "gpt-6.2-sol", label: "GPT", isDefault: true, efforts: [{ value: "low", label: "低" }, { value: "high", label: "高" }], defaultEffort: "low" }];
  function supportedCtx(options = ["bot", "agent", "model", "effort"]) {
    return { commands: [{ command: "bot set", path: ["bot", "set"], flags: [...options, "json"] }] };
  }
  function makeRunner(overrides: {
    bots?: unknown[];
    agents?: unknown[];
    models?: unknown;
    ctx?: unknown;
    ctxFail?: boolean;
    setResult?: OrcaRes;
    installedFail?: boolean;
    modelsFail?: boolean;
    verifyAgent?: string | null;
    /** 切换后 bot list 对未指定的 model / effort 显式返回 null（复读明确确认为空 / 默认） */
    explicitNullReadback?: boolean;
  } = {}) {
    const argvLog: string[][] = [];
    let switched = false;
    let setModel: string | undefined;
    let setEffort: string | undefined;
    const runOrca = async (args: string[]) => {
      argvLog.push([...args]);
      const j = args.join(" ");
      if (args[0] === "agent-context") {
        if (overrides.ctxFail) return { ok: false, error: "ctx boom" };
        return { ok: true, result: overrides.ctx !== undefined ? overrides.ctx : supportedCtx() };
      }
      if (args[0] === "bot" && args[1] === "list") {
        if (overrides.verifyAgent !== undefined && overrides.verifyAgent !== null && switched) {
          return { ok: true, result: { bots: [{ id: "bot-1", name: "研发 助手", agent: overrides.verifyAgent }] } };
        }
        const bots = (overrides.bots ?? [BOT]).map((b) => {
          if (!(b && typeof b === "object" && (b as { id?: string }).id === "bot-1" && switched)) return b;
          return {
            ...(b as object),
            agent: "codex",
            ...(setModel !== undefined ? { model: setModel } : overrides.explicitNullReadback ? { model: null } : {}),
            ...(setEffort !== undefined ? { effort: setEffort } : overrides.explicitNullReadback ? { effort: null } : {}),
          };
        });
        return { ok: true, result: { bots } };
      }
      if (args[0] === "agent" && args[1] === "installed") {
        if (overrides.installedFail) return { ok: false, error: "installed boom" };
        return { ok: true, result: { agents: overrides.agents ?? [{ id: "claude" }, { id: "codex" }] } };
      }
      if (args[0] === "agent" && args[1] === "models") {
        if (overrides.modelsFail) return { ok: false, error: "models boom" };
        return { ok: true, result: { models: overrides.models ?? MODELS } };
      }
      if (args[0] === "bot" && args[1] === "set") {
        switched = true;
        setModel = args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined;
        setEffort = args.includes("--effort") ? args[args.indexOf("--effort") + 1] : undefined;
        return overrides.setResult ?? { ok: true, result: {} };
      }
      return { ok: false, error: `unexpected ${j}` };
    };
    return { runOrca: runOrca as never, argvLog, botSetCalls: () => argvLog.filter((a) => a[0] === "bot" && a[1] === "set") };
  }

  const cmd = (payload: Record<string, unknown>) => ({ id: "cmd-1", commandType: "bot.set_model", hostKind: "local", payload });
  const goodPayload = { orcaBotId: "bot-1", agent: "codex", model: "gpt-6.2-sol", effort: "high" };
  const deps = (runOrca: never) => ({ runOrca, reportProgress: async () => {} });

  it("快乐路径：argv 精确、本机名（含中文与空格）为单一 argv 元素、返回 applied", async () => {
    const { runOrca, botSetCalls } = makeRunner();
    const result = await executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never);
    assert.deepEqual(result, {
      status: "applied",
      verified: true,
      orcaBotId: "bot-1",
      requested: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
      observed: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
      applied: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
    });
    assert.equal(botSetCalls().length, 1);
    assert.deepEqual(botSetCalls()[0], ["bot", "set", "--bot", "研发 助手", "--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "high", "--environment", "local", "--json"]);
  });

  it("model/effort 为 null 时 argv 不含 --model / --effort；复读未明确给出 model/effort 时只报 unverified", async () => {
    const { runOrca: silentRunOrca } = makeRunner();
    const silent = await executeBotSetModel(cmd({ orcaBotId: "bot-1", agent: "codex", model: null, effort: null }) as never, deps(silentRunOrca) as never);
    assert.deepEqual(silent, {
      status: "unverified",
      verified: false,
      orcaBotId: "bot-1",
      requested: { agent: "codex", model: null, effort: null },
      observed: null,
      applied: null,
    }, "复读缺 model / effort 键不得伪造成已验证的 null");
    const { runOrca, botSetCalls } = makeRunner({ explicitNullReadback: true });
    const result = await executeBotSetModel(cmd({ orcaBotId: "bot-1", agent: "codex", model: null, effort: null }) as never, deps(runOrca) as never);
    assert.deepEqual(result, {
      status: "applied",
      verified: true,
      orcaBotId: "bot-1",
      requested: { agent: "codex", model: null, effort: null },
      observed: { agent: "codex", model: null, effort: null },
      applied: { agent: "codex", model: null, effort: null },
    });
    const argv = botSetCalls()[0];
    assert.equal(argv.includes("--model"), false);
    assert.equal(argv.includes("--effort"), false);
    assert.deepEqual(argv, ["bot", "set", "--bot", "研发 助手", "--agent", "codex", "--environment", "local", "--json"]);
  });

  it("拒绝矩阵：任何前置校验失败都绝不调用 bot set", async () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["未知 orcaBotId", { ...goodPayload, orcaBotId: "bot-ghost" }, /本机不存在该 Bot/],
      ["恶意 agent", { ...goodPayload, agent: "--model" }, /不安全字符/],
      ["恶意 model", { ...goodPayload, model: "-x" }, /不安全字符/],
    ];
    for (const [label, payload, re] of cases) {
      const { runOrca, botSetCalls } = makeRunner();
      await assert.rejects(() => executeBotSetModel(cmd(payload) as never, deps(runOrca) as never), re, label);
      assert.equal(botSetCalls().length, 0, `${label}：bot set 不得执行`);
    }
    // 远端部署（带 server 字段）不可作为目标
    {
      const { runOrca, botSetCalls } = makeRunner({ bots: [{ id: "bot-1", name: "研发 助手", agent: "claude", server: "remote" }] });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /本机不存在该 Bot/);
      assert.equal(botSetCalls().length, 0);
    }
    // payload 里的 botName 被忽略，永远用本机清单名称
    {
      const { runOrca, botSetCalls } = makeRunner();
      await executeBotSetModel(cmd({ ...goodPayload, botName: "--agent" }) as never, deps(runOrca) as never);
      assert.equal(botSetCalls()[0][3], "研发 助手", "argv 使用本机名称而非 payload.botName");
    }
    // 本机 Bot 名以 - 开头 / 含换行 → 拒绝
    for (const badName of ["-evil", "坏\n名字"]) {
      const { runOrca, botSetCalls } = makeRunner({ bots: [{ id: "bot-1", name: badName, agent: "claude" }] });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /Bot 名称含不安全字符/);
      assert.equal(botSetCalls().length, 0);
    }
    // 基座未安装 / 模型不在目录 / 档位不在目录 / 探测失败
    {
      const { runOrca, botSetCalls } = makeRunner({ agents: [{ id: "claude" }] });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /目标基座不在本机已安装目录/);
      assert.equal(botSetCalls().length, 0);
    }
    {
      const { runOrca, botSetCalls } = makeRunner({ models: [{ id: "other-model", efforts: ["high"] }] });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /目标模型不在该基座/);
      assert.equal(botSetCalls().length, 0);
    }
    {
      const { runOrca, botSetCalls } = makeRunner({ models: [{ id: "gpt-6.2-sol", efforts: ["low"] }] });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /目标推理档位不在该模型/);
      assert.equal(botSetCalls().length, 0);
    }
    {
      const { runOrca, botSetCalls } = makeRunner({ modelsFail: true });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /无法校验本机基座 \/ 模型目录/);
      assert.equal(botSetCalls().length, 0);
    }
    {
      const { runOrca, botSetCalls } = makeRunner({ installedFail: true });
      await assert.rejects(() => executeBotSetModel(cmd({ ...goodPayload, model: null, effort: null }) as never, deps(runOrca) as never), /无法校验本机基座 \/ 模型目录/);
      assert.equal(botSetCalls().length, 0);
    }
    // 能力：不支持 / 未知 / 缺 model 选项 / 缺 effort 选项
    {
      const { runOrca, botSetCalls } = makeRunner({ ctx: { commands: [] } });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /当前主机的 Orca CLI 不支持 bot set/);
      assert.equal(botSetCalls().length, 0);
    }
    {
      const { runOrca, botSetCalls } = makeRunner({ ctxFail: true });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /当前主机的 Orca CLI 不支持 bot set/);
      assert.equal(botSetCalls().length, 0);
    }
    {
      const { runOrca, botSetCalls } = makeRunner({ ctx: supportedCtx(["bot", "agent", "effort"]) });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /不支持为 Bot 指定模型/);
      assert.equal(botSetCalls().length, 0);
    }
    {
      const { runOrca, botSetCalls } = makeRunner({ ctx: supportedCtx(["bot", "agent", "model"]) });
      await assert.rejects(() => executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never), /不支持为 Bot 指定推理档位/);
      assert.equal(botSetCalls().length, 0);
    }
  });

  it("CLI 失败：错误脱敏（令牌 / 宿主路径不回显）；切换后校验失败", async () => {
    const token = "Bearer " + "t".repeat(30);
    const home = "/Users/" + "someone" + "/x";
    const { runOrca } = makeRunner({ setResult: { ok: false, error: `${token} at ${home}` } });
    try {
      await executeBotSetModel(cmd(goodPayload) as never, deps(runOrca) as never);
      assert.fail("应当抛出");
    } catch (e) {
      const msg = (e as Error).message;
      assert.ok(msg.startsWith("切换 Bot 基座 / 模型失败："));
      assert.equal(msg.includes(token), false, "错误不得包含令牌");
      assert.equal(msg.includes(home), false, "错误不得包含宿主路径");
      assert.equal(msg.includes("someone"), false);
    }
    // post-verify：复读缺少 model/effort 来源 → unverified 回执（不抛出；由 OA 按失败收尾）
    {
      const { runOrca: r2 } = makeRunner({ verifyAgent: "claude" });
      const unverified = await executeBotSetModel(cmd(goodPayload) as never, deps(r2) as never);
      assert.equal((unverified as { status?: string }).status, "unverified");
      assert.equal((unverified as { applied?: unknown }).applied, null);
    }
  });
});

describe("Bridge 3.6.0 · 引擎集成（runCommandsOnce → complete/fail 回执）", () => {
  function engineExec(script: Handler) {
    const argvLog: string[][] = [];
    const exec = async (_bin: string, args: string[]) => {
      argvLog.push([...args]);
      const r = script(args);
      return r ?? { ok: false, error: "unexpected" };
    };
    return { exec: exec as never, argvLog };
  }
  const MODELS = [{ id: "gpt-6.2-sol", efforts: ["low", "high"] }];
  function engineScript(setResult: ExecResult | null): Handler {
    let switched = false;
    let model: string | undefined;
    let effort: string | undefined;
    return (args) => {
      if (args[0] === "agent-context") return okJson({ commands: [{ command: "bot set", path: ["bot", "set"], flags: ["bot", "agent", "model", "effort", "json"] }] });
      if (args[0] === "bot" && args[1] === "list") return okJson({ bots: [{ id: "bot-1", name: "研发 助手", agent: switched ? "codex" : "claude", ...(switched && model !== undefined ? { model } : {}), ...(switched && effort !== undefined ? { effort } : {}) }] });
      if (args[0] === "agent" && args[1] === "installed") return okJson({ agents: [{ id: "claude" }, { id: "codex" }] });
      if (args[0] === "agent" && args[1] === "models") return okJson({ models: MODELS });
      if (args[0] === "bot" && args[1] === "set") {
        switched = true;
        model = args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined;
        effort = args.includes("--effort") ? args[args.indexOf("--effort") + 1] : undefined;
        return setResult ?? okJson({});
      }
      return undefined;
    };
  }

  async function driveOnce(exec: never, payload: Record<string, unknown>) {
    const posted: { url: string; body: Record<string, unknown> }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      posted.push({ url: s, body });
      if (s.endsWith("/commands/claim")) {
        return new Response(JSON.stringify({ commands: [{ id: "c-set", commandType: "bot.set_model", hostKind: "local", payload }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const code = await runCommandsOnce(
      { configPath: "/nonexistent", orcaBin: "orca" },
      { config: { url: "http://oa.local", token: "tok" }, fetchImpl, exec, heartbeatMs: 0, stdout: () => {}, stderr: () => {} },
    );
    return { code, posted };
  }

  it("成功：complete 回执携带 applied 结果", async () => {
    const { exec } = engineExec(engineScript(null));
    const { code, posted } = await driveOnce(exec, { orcaBotId: "bot-1", agent: "codex", model: "gpt-6.2-sol", effort: "high" });
    assert.equal(code, 0);
    const complete = posted.find((p) => p.url.endsWith("/commands/c-set/complete"));
    assert.ok(complete, "应上报 complete");
    assert.deepEqual(complete.body, {
      status: "applied",
      verified: true,
      orcaBotId: "bot-1",
      requested: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
      observed: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
      applied: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
    });
    assert.equal(posted.some((p) => p.url.endsWith("/commands/c-set/fail")), false);
  });

  it("失败：fail 回执错误脱敏且不含目录/配置数据", async () => {
    const token = "sk-" + "k".repeat(30);
    const home = "/Users/" + "someone" + "/bot.json";
    const { exec } = engineExec(engineScript({ ok: false, error: `orca bot set failed: ${token} in ${home}` }));
    const { code, posted } = await driveOnce(exec, { orcaBotId: "bot-1", agent: "codex", model: "gpt-6.2-sol", effort: "high" });
    assert.equal(code, 0);
    const fail = posted.find((p) => p.url.endsWith("/commands/c-set/fail"));
    assert.ok(fail, "应上报 fail");
    const errText = String(fail.body.error || "");
    assert.ok(errText.includes("切换 Bot 基座 / 模型失败"));
    assert.equal(errText.includes(token), false, "回执不得包含令牌");
    assert.equal(errText.includes(home), false, "回执不得包含宿主路径");
    assert.equal(errText.includes("someone"), false);
    assert.equal(posted.some((p) => p.url.endsWith("/commands/c-set/complete")), false);
  });
});
