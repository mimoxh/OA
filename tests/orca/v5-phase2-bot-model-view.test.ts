// v5 Phase2 · Bot 基座/模型切换器纯视图模型：nextBotModelSelection / describeBotModelSwitcher（无 DB）。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  describeBotModelSwitcher,
  nextBotModelSelection,
  validateBotModelSelection,
  type BotModelCatalogAgent,
  type BotModelStateDTO,
} from "../../src/lib/orca/bot-model-shared";

const AGENTS: BotModelCatalogAgent[] = [
  {
    id: "claude",
    name: "Claude",
    isDefault: true,
    models: [
      { id: "opus", label: "Opus", isDefault: true, efforts: [{ value: "low", label: "低" }, { value: "high", label: "高" }], defaultEffort: "low" },
      { id: "sonnet", label: "Sonnet", isDefault: false, efforts: [{ value: "high", label: "高" }], defaultEffort: null },
    ],
  },
  {
    id: "codex",
    name: null,
    isDefault: false,
    models: [
      { id: "gpt-6.2-sol", label: "GPT 6.2", isDefault: false, efforts: [], defaultEffort: null },
      { id: "mimo-v2.5-pro[1M]", label: "Mimo Pro", isDefault: true, efforts: [{ value: "low", label: "低" }], defaultEffort: "low" },
    ],
  },
];

function state(partial: Partial<BotModelStateDTO> = {}): BotModelStateDTO {
  return {
    botId: "b1" as BotModelStateDTO["botId"],
    canManage: true,
    current: { agent: "claude", model: "opus", effort: "low" },
    pending: null,
    lastError: null,
    agents: AGENTS,
    hostOnline: true,
    switchable: true,
    unavailableReason: null,
    unavailableHint: null,
    ...partial,
  };
}

describe("nextBotModelSelection", () => {
  const cur = { agent: "claude", model: "opus", effort: "low" };

  it("换基座 → 默认模型 + 其 defaultEffort", () => {
    assert.deepEqual(nextBotModelSelection(AGENTS, cur, { agent: "codex" }), { agent: "codex", model: "mimo-v2.5-pro[1M]", effort: "low" });
    // 目标基座默认模型的 defaultEffort 不在档位列表 → null（codex 无此情形，构造验算）
    const agents: BotModelCatalogAgent[] = [{ id: "x", name: null, isDefault: false, models: [{ id: "m", label: "m", isDefault: true, efforts: [], defaultEffort: "low" }] }];
    assert.deepEqual(nextBotModelSelection(agents, { agent: null, model: null, effort: null }, { agent: "x" }), { agent: "x", model: "m", effort: null });
  });

  it("换模型：保留仍有效的档位；否则 defaultEffort；都没有则 null", () => {
    // opus low → sonnet 无 low：sonnet 无 defaultEffort → null
    assert.deepEqual(nextBotModelSelection(AGENTS, cur, { model: "sonnet" }), { agent: "claude", model: "sonnet", effort: null });
    // opus high → sonnet 有 high：保留
    assert.deepEqual(nextBotModelSelection(AGENTS, { ...cur, effort: "high" }, { model: "sonnet" }), { agent: "claude", model: "sonnet", effort: "high" });
    // defaultEffort 兜底
    const agents: BotModelCatalogAgent[] = [{ id: "claude", name: null, isDefault: true, models: [
      { id: "a", label: "a", isDefault: true, efforts: [{ value: "low", label: "低" }], defaultEffort: null },
      { id: "b", label: "b", isDefault: false, efforts: [{ value: "mid", label: "中" }], defaultEffort: "mid" },
    ] }];
    assert.deepEqual(nextBotModelSelection(agents, { agent: "claude", model: "a", effort: "low" }, { model: "b" }), { agent: "claude", model: "b", effort: "mid" });
  });

  it("model → null 清空档位", () => {
    assert.deepEqual(nextBotModelSelection(AGENTS, cur, { model: null }), { agent: "claude", model: null, effort: null });
  });

  it("换档位：保留 agent+model；无模型 → null", () => {
    assert.deepEqual(nextBotModelSelection(AGENTS, cur, { effort: "high" }), { agent: "claude", model: "opus", effort: "high" });
    assert.deepEqual(nextBotModelSelection(AGENTS, { agent: "claude", model: null, effort: null }, { effort: "high" }), null);
  });

  it("未知目标 / current.agent 为 null 且非换基座 → null", () => {
    assert.equal(nextBotModelSelection(AGENTS, cur, { agent: "ghost" }), null);
    assert.equal(nextBotModelSelection(AGENTS, cur, { model: "ghost" }), null);
    assert.equal(nextBotModelSelection(AGENTS, { agent: null, model: null, effort: null }, { model: "opus" }), null);
    assert.equal(nextBotModelSelection(AGENTS, { agent: null, model: null, effort: null }, { effort: "low" }), null);
  });

  it("所有非 null 结果必过 validateBotModelSelection", () => {
    const cases = [
      nextBotModelSelection(AGENTS, cur, { agent: "codex" }),
      nextBotModelSelection(AGENTS, cur, { model: "sonnet" }),
      nextBotModelSelection(AGENTS, cur, { model: null }),
      nextBotModelSelection(AGENTS, cur, { effort: "high" }),
      nextBotModelSelection(AGENTS, cur, { effort: null }),
    ];
    for (const sel of cases) {
      if (!sel) continue;
      assert.equal(validateBotModelSelection(AGENTS, sel).ok, true, JSON.stringify(sel));
    }
  });
});

describe("describeBotModelSwitcher", () => {
  it("idle：标签按目录解析，fallback 未设置/默认模型/默认", () => {
    const v = describeBotModelSwitcher(state(), null);
    assert.equal(v.status, "idle");
    assert.equal(v.agentLabel, "Claude");
    assert.equal(v.modelLabel, "Opus");
    assert.equal(v.effortLabel, "低");
    assert.equal(v.disabled, false);
    assert.deepEqual(v.shown, { agent: "claude", model: "opus", effort: "low" });
    const bare = describeBotModelSwitcher(state({ current: { agent: null, model: null, effort: null } }), null);
    assert.equal(bare.agentLabel, "未设置");
    assert.equal(bare.modelLabel, "默认模型");
    assert.equal(bare.effortLabel, "默认");
    // 目录缺 name / 模型不在目录 → 裸 id
    const raw = describeBotModelSwitcher(state({ current: { agent: "codex", model: "ghost-model", effort: "xlow" } }), null);
    assert.equal(raw.agentLabel, "codex", "codex 无 name → 裸 id");
    assert.equal(raw.modelLabel, "ghost-model");
  });

  it("乐观选择 = pending，覆盖 shown", () => {
    const v = describeBotModelSwitcher(state(), { agent: "codex", model: "gpt-6.2-sol", effort: null });
    assert.equal(v.status, "pending");
    assert.equal(v.disabled, true);
    assert.deepEqual(v.shown, { agent: "codex", model: "gpt-6.2-sol", effort: null });
    assert.equal(v.statusText, "切换中…");
  });

  it("服务端 pending + 主机离线 → 已排队，主机上线后生效", () => {
    const v = describeBotModelSwitcher(state({
      hostOnline: false,
      pending: { agent: "codex", model: "gpt-6.2-sol", effort: null, commandId: "c1", requestedAt: "t", requestedByMe: true, hostOffline: true },
    }), null);
    assert.equal(v.status, "pending");
    assert.equal(v.statusText, "已排队，主机上线后生效");
    assert.equal(v.shown.agent, "codex");
  });

  it("failed：内联错误 + chips 回落到 current", () => {
    const v = describeBotModelSwitcher(state({
      lastError: { agent: "codex", model: null, effort: null, message: "主机繁忙", at: "t" },
    }), null);
    assert.equal(v.status, "failed");
    assert.equal(v.statusText, "切换失败：主机繁忙");
    assert.deepEqual(v.shown, { agent: "claude", model: "opus", effort: "low" });
  });

  it("unavailable：hint 为状态文本，disabled；优先级 pending > unavailable > failed", () => {
    const v = describeBotModelSwitcher(state({
      switchable: false,
      unavailableReason: "bridge_upgrade_required",
      unavailableHint: "请升级主机 Orca 后重试",
      lastError: { agent: "codex", model: null, effort: null, message: "x", at: "t" },
    }), null);
    assert.equal(v.status, "unavailable", "unavailable 优先于 failed");
    assert.equal(v.statusText, "请升级主机 Orca 后重试");
    assert.equal(v.disabled, true);
    const bothPending = describeBotModelSwitcher(state({
      switchable: false,
      unavailableHint: "hint",
      pending: { agent: "codex", model: null, effort: null, commandId: "c", requestedAt: "t", requestedByMe: false, hostOffline: false },
    }), null);
    assert.equal(bothPending.status, "pending", "pending 优先于 unavailable");
  });
});
