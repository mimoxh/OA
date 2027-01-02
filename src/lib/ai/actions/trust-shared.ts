/**
 * 个人 L2 信任策略（AiTrustPolicy）的共享常量与纯函数（客户端 / 服务端共用，不依赖数据库与 next/*）：
 * 哪些动作可以开启免确认、默认风险分组与限流阈值。
 * - L1：默认直接执行 + 10 分钟可撤销，不需要信任策略；
 * - L2（含按目标动态判为 L2 的动作）：默认待拍板。免确认只对本人独占的对象生效，由动作的 prepare 用 ownTarget 判断；
 *   涉及他人的一律确认，唯一的例外是发消息。不可能只影响本人、或本人独占时已经直接执行的动作没有开关；
 * - L3：高危强门禁，永久锁定，任何路径都不能开启（写入与执行两层拒绝）；复合计划元动作也不参与。
 */
import { AI_ACTION_DEFS, AI_ACTION_DOMAINS, AI_PLAN_ACTION, aiActionMeta, type AiActionDomain, type AiActionMeta, type AiActionName } from "./catalog";

export const TRUST_DEFAULT_MAX_PER_MINUTE = 10;
export const TRUST_MIN_PER_MINUTE = 1;
export const TRUST_MAX_PER_MINUTE = 60;
/** 限流统计窗口：过去 1 分钟内按信任策略自动执行的次数 */
export const TRUST_RATE_WINDOW_MS = 60_000;

export type TrustTier = "L1" | "L2" | "L3";

export const TRUST_TIER_META: Record<TrustTier, { label: string; hint: string; color: "green" | "blue" | "red" }> = {
  L1: { label: "L1 默认直执可撤", hint: "个人可逆操作直接执行，回执卡 10 分钟内可一键撤销", color: "green" },
  L2: { label: "L2 默认待拍板", hint: "涉及他人或重要变更，生成待确认卡由你确认", color: "blue" },
  L3: { label: "L3 高危强门禁", hint: "永久强确认：必须本人在卡片上二次勾选确认，不能开启免确认", color: "red" },
};

/** 信任策略页的业务模块（不含复合计划元动作域） */
export const TRUST_DOMAINS = AI_ACTION_DOMAINS.filter((d) => d.key !== "plan");

/** 写动作的默认风险分组：只要可能判为 L3 就按 L3 锁定；可能判为 L2 的归入 L2；其余为 L1 */
export function trustTierOf(meta: Pick<AiActionMeta, "risk" | "riskRange">): TrustTier {
  const range = meta.risk === "dynamic" ? (meta.riskRange ?? ["L2"]) : meta.risk === "L0" ? [] : [meta.risk];
  if (range.includes("L3")) return "L3";
  if (range.includes("L2")) return "L2";
  return "L1";
}

/** 免确认只管本人独占的对象；发消息总会发给别人，单独作为例外 */
export const TRUST_MESSAGE_ACTION = "im_send_message";

/** 可以开启免确认的动作 → 开启后在什么范围内生效。与各动作 prepare 返回的 ownTarget 对应 */
export const TRUST_SCOPES: Partial<Record<AiActionName, string>> = {
  [TRUST_MESSAGE_ACTION]: "例外：消息会发给别人，开启后不再逐条确认",
  calendar_create_event: "没有其他参会人的日程",
  calendar_update_event: "你组织、没有其他参会人的日程",
  docs_delete_database_row: "你个人空间里的多维表格",
  pms_create_task: "只有你参与的独立任务（带子任务时）",
  pms_create_project: "只有你一人、不公开的项目",
  pms_create_milestone: "只有你一人、不公开的项目",
  pms_update_milestone: "只有你一人、不公开的项目",
  crm_upsert_customer: "你负责的客户",
  crm_upsert_opportunity: "你负责的商机，客户也由你负责",
  crm_change_opportunity_stage: "你负责的商机，客户也由你负责",
  crm_create_followup: "你负责的客户",
  crm_create_contact: "你负责的客户",
  crm_update_contact: "你负责的客户",
  workflow_create_draft: "归你所有的新草稿",
};

/** 开启免确认后在什么范围内生效；没有开关的动作返回 null */
export const trustScopeOf = (name: string): string | null => (isTrustableAction(name) ? ((TRUST_SCOPES as Record<string, string>)[name] ?? null) : null);

/** 可以开启免确认的动作：开关仍有作用的写动作，且默认分组为 L2 */
export function isTrustableAction(name: string): boolean {
  const m = aiActionMeta(name);
  return !!m && m.access === "write" && trustTierOf(m) === "L2" && Object.hasOwn(TRUST_SCOPES, m.name);
}

/** 说明页的三层：red 红线，others 涉及他人每次确认，own 只影响本人时可以直接执行或免确认 */
export type TrustLayer = "red" | "others" | "own";

export function trustLayerOf(meta: AiActionMeta): TrustLayer {
  const tier = trustTierOf(meta);
  if (tier === "L3") return "red";
  if (meta.name === TRUST_MESSAGE_ACTION) return "others";
  return tier === "L1" || meta.riskRange?.includes("L1") || isTrustableAction(meta.name) ? "own" : "others";
}

/** L3 永久强门禁：不能创建信任策略，执行层即使查到记录也强制忽略 */
export function isTrustLockedAction(name: string): boolean {
  const m = aiActionMeta(name);
  return !!m && m.access === "write" && trustTierOf(m) === "L3";
}

/** 每分钟上限规整到 [1, 60]（非法值回落默认 10） */
export function clampTrustRate(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return TRUST_DEFAULT_MAX_PER_MINUTE;
  return Math.min(TRUST_MAX_PER_MINUTE, Math.max(TRUST_MIN_PER_MINUTE, Math.floor(n)));
}

/** 按业务模块分组的全部写动作（不含复合计划元动作） */
export function trustCatalog(): { domain: (typeof TRUST_DOMAINS)[number]; actions: AiActionMeta[] }[] {
  const writes = AI_ACTION_DEFS.filter((d) => d.access === "write" && d.name !== AI_PLAN_ACTION) as readonly AiActionMeta[];
  return TRUST_DOMAINS.map((domain) => ({ domain, actions: writes.filter((a) => a.domain === (domain.key as AiActionDomain)) })).filter((g) => g.actions.length > 0);
}
