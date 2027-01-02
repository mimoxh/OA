/**
 * 个人 L2 信任策略（AiTrustPolicy）：本人在交互会话中触发自己开启了「免确认」的 L2 动作时，网关跳过待确认卡直接执行。
 * 不依赖 next/*：网关、/settings/ai 的 Server Action 与单元测试共用。
 *
 * 安全边界：
 * - 只能读写本人的策略（userId 一律来自登录会话 / 工具上下文，超级管理员同样不能查看或代改他人的策略）；
 * - L3 高危动作与复合计划元动作不能写入（API 层拒绝），执行层即使查到记录也强制忽略（见 activeTrustRule）；
 * - 只对本人独占的对象生效，涉及他人的仍待确认，发消息例外（见 gateway.ts 的 executeTrusted 与 ./own-target）；
 * - 只在交互态生效：定时巡检等无人值守上下文一律退回待拍板卡，工作流的运行（含手动）也不适用；
 * - 操作工作流的动作（WORKFLOW_TOOL_ACTIONS）只在 OA 自己的对话里可以免确认：经 Hermes MCP 与 REST API 发起的 L2 一律待拍板；
 * - 每分钟最多 maxPerMinute 次（默认 10），超出时网关退回待确认卡并提示触发限流保护；
 * - 免确认不等于放大权限：执行前仍以本人当前身份 guard + prepare + execute 完整校验 RBAC 与数据范围。
 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { isUnattendedContext, loadToolContext, type AiToolContext } from "../tools/context";
import { aiActionMeta, isWorkflowToolAction, type AiRiskLevel } from "./catalog";
import { actionDef } from "./registry";
import {
  clampTrustRate,
  isTrustableAction,
  isTrustLockedAction,
  TRUST_DEFAULT_MAX_PER_MINUTE,
  TRUST_RATE_WINDOW_MS,
  trustCatalog,
  trustLayerOf,
  trustScopeOf,
  trustTierOf,
  type TrustLayer,
  type TrustTier,
} from "./trust-shared";

export type TrustRule = { id: string; maxPerMinute: number };

/** 1 分钟内按信任策略自动执行的次数已达上限：网关退回待确认卡 */
export class TrustRateLimited extends Error {
  constructor(
    readonly count: number,
    readonly max: number,
  ) {
    super(`信任策略限流：1 分钟内已自动执行 ${count} 次（上限 ${max} 次）`);
  }
}

/** 设置信任策略时的业务错误：原因直接展示给用户 */
export class TrustPolicyError extends Error {}

/** 当前调用可用的信任规则；不满足任一条件（无人值守、工作流运行、不在会话中、外部 Agent 操作工作流、L3 / 不可信任的动作、未开启）返回 null */
export async function activeTrustRule(ctx: AiToolContext, actionName: string): Promise<TrustRule | null> {
  if (isUnattendedContext(ctx) || ctx.source === "workflow" || !ctx.chat || !isTrustableAction(actionName)) return null;
  if ((ctx.source === "mcp" || ctx.source === "api") && isWorkflowToolAction(actionName)) return null;
  const row = await ctx.client.aiTrustPolicy.findUnique({ where: { userId_actionName: { userId: ctx.user.id, actionName } } });
  return row?.autoApprove ? { id: row.id, maxPerMinute: clampTrustRate(row.maxPerMinute) } : null;
}

/** 过去 1 分钟内本人该动作按信任策略自动执行的次数（含已撤销的） */
export function countTrustedRuns(client: DbClient, userId: string, actionName: string, now = new Date()): Promise<number> {
  return client.aiActionDraft.count({ where: { userId, actionName, autoApproved: true, createdAt: { gte: new Date(now.getTime() - TRUST_RATE_WINDOW_MS) } } });
}

// ── 信任策略页 ──

export type TrustActionView = {
  name: string;
  label: string;
  emoji: string;
  description: string;
  risk: AiRiskLevel | "dynamic";
  riskHint: string | null;
  tier: TrustTier;
  /** 说明页上放在哪一层，见 trustLayerOf */
  layer: TrustLayer;
  /** 可开启免确认 */
  trustable: boolean;
  /** 开启后在什么范围内生效；没有开关时为 null */
  scope: string | null;
  /** L3 永久强确认门禁 */
  locked: boolean;
  autoApprove: boolean;
  maxPerMinute: number;
  /** 近 24 小时按信任策略自动执行的次数 */
  recentAuto: number;
};

export type TrustSettingsView = {
  groups: { key: string; label: string; emoji: string; actions: TrustActionView[] }[];
  enabledCount: number;
  /** 以前开启过、现在不再生效的动作数：设置还在库里，只是执行时不再使用 */
  retiredCount: number;
  defaultMaxPerMinute: number;
};

/** 本人有权使用的全部 AI 写动作（按业务模块分组）及本人的信任策略 */
export async function loadTrustSettings(client: DbClient, userId: string, now = new Date()): Promise<TrustSettingsView> {
  const ctx = await loadToolContext(client, userId);
  if (!ctx) throw new TrustPolicyError("当前账号不可用");
  // 写动作的 available 要求在会话中：用占位会话判断「权限 / 应用启停」层面是否可用
  const probe: AiToolContext = { ...ctx, chat: { conversationId: "", botUserId: "", replyToId: null, threadRootId: null } };
  const [rows, recent] = await Promise.all([
    client.aiTrustPolicy.findMany({ where: { userId } }),
    client.aiActionDraft.groupBy({ by: ["actionName"], where: { userId, autoApproved: true, createdAt: { gte: new Date(now.getTime() - 86_400_000) } }, _count: { _all: true } }),
  ]);
  const policy = new Map(rows.map((r) => [r.actionName, r]));
  const recentOf = new Map(recent.map((r) => [r.actionName ?? "", r._count._all]));
  const groups = trustCatalog()
    .map(({ domain, actions }) => ({
      key: domain.key,
      label: domain.label,
      emoji: domain.emoji,
      actions: actions
        .filter((a) => actionDef(a.name)?.available(probe))
        .map((a): TrustActionView => {
          const tier = trustTierOf(a);
          const trustable = isTrustableAction(a.name);
          const p = policy.get(a.name);
          return {
            name: a.name,
            label: a.label,
            emoji: a.emoji,
            description: a.description,
            risk: a.risk,
            riskHint: a.riskHint ?? null,
            tier,
            layer: trustLayerOf(a),
            trustable,
            scope: trustScopeOf(a.name),
            locked: tier === "L3",
            // L3 / 不可信任的动作即使库里有记录也显示为未开启
            autoApprove: trustable && !!p?.autoApprove,
            maxPerMinute: p ? clampTrustRate(p.maxPerMinute) : TRUST_DEFAULT_MAX_PER_MINUTE,
            recentAuto: recentOf.get(a.name) ?? 0,
          };
        }),
    }))
    .filter((g) => g.actions.length > 0);
  const retiredCount = rows.filter((r) => r.autoApprove && !isTrustableAction(r.actionName)).length;
  return { groups, enabledCount: groups.reduce((n, g) => n + g.actions.filter((a) => a.autoApprove).length, 0), retiredCount, defaultMaxPerMinute: TRUST_DEFAULT_MAX_PER_MINUTE };
}

export type TrustPolicyInput = { actionName: string; autoApprove: boolean; maxPerMinute?: number | null };

/** 开启 / 关闭本人某个 L2 动作的免确认，或调整每分钟上限；L3 与不可信任的动作直接拒绝 */
export async function setTrustPolicy(client: DbClient, userId: string, input: TrustPolicyInput): Promise<TrustActionView> {
  const meta = aiActionMeta(input.actionName);
  if (!meta || meta.access !== "write") throw new TrustPolicyError("未知的 AI 写动作");
  if (isTrustLockedAction(meta.name)) throw new TrustPolicyError(`「${meta.label}」是 L3 高危动作，永久强确认门禁，不能开启免确认`);
  if (!isTrustableAction(meta.name)) throw new TrustPolicyError(trustLayerOf(meta) === "others" ? `「${meta.label}」总会涉及他人，每次都要本人确认` : `「${meta.label}」只影响本人时已经直接执行，涉及他人时要确认，没有免确认开关`);
  const ctx = await loadToolContext(client, userId);
  if (!ctx) throw new TrustPolicyError("当前账号不可用");
  const probe: AiToolContext = { ...ctx, chat: { conversationId: "", botUserId: "", replyToId: null, threadRootId: null } };
  if (input.autoApprove && !actionDef(meta.name)?.available(probe)) throw new TrustPolicyError(`你没有使用「${meta.label}」的权限（或对应应用已停用）`);
  const maxPerMinute = input.maxPerMinute === undefined || input.maxPerMinute === null ? undefined : clampTrustRate(input.maxPerMinute);
  const row = await client.aiTrustPolicy.upsert({
    where: { userId_actionName: { userId, actionName: meta.name } },
    create: { userId, actionName: meta.name, autoApprove: input.autoApprove, maxPerMinute: maxPerMinute ?? TRUST_DEFAULT_MAX_PER_MINUTE },
    update: { autoApprove: input.autoApprove, ...(maxPerMinute !== undefined ? { maxPerMinute } : {}) },
  });
  // 个人配置只属于本人：审计只记录「调整了个人信任策略」，不记录具体动作（管理员能查看审计日志）
  await audit(client, { entityType: "ai_trust", entityId: userId, action: "update", detail: "调整个人 AI 信任策略", userId });
  const recent = await client.aiActionDraft.count({ where: { userId, actionName: meta.name, autoApproved: true, createdAt: { gte: new Date(Date.now() - 86_400_000) } } });
  return {
    name: meta.name,
    label: meta.label,
    emoji: meta.emoji,
    description: meta.description,
    risk: meta.risk,
    riskHint: meta.riskHint ?? null,
    tier: trustTierOf(meta),
    layer: trustLayerOf(meta),
    trustable: true,
    scope: trustScopeOf(meta.name),
    locked: false,
    autoApprove: row.autoApprove,
    maxPerMinute: clampTrustRate(row.maxPerMinute),
    recentAuto: recent,
  };
}

/** 一键全部恢复默认待确认：关闭本人全部免确认（保留自定义的每分钟上限，下次开启时沿用） */
export async function resetTrustPolicies(client: DbClient, userId: string): Promise<number> {
  const { count } = await client.aiTrustPolicy.updateMany({ where: { userId, autoApprove: true }, data: { autoApprove: false } });
  if (count) await audit(client, { entityType: "ai_trust", entityId: userId, action: "reset", detail: "个人 AI 信任策略全部恢复默认待确认", userId });
  return count;
}
