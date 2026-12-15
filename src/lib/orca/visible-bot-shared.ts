/**
 * 观众可见 Bot 身份的品牌类型（client-safe，零依赖）。
 *
 * 私有 Orca Bot 的 id 与显示名只对所有者 / 被授权人可见。发给 viewer 的 DTO 字段一律用 VisibleBotId / VisibleBotName；
 * 它们只能由 visibleBotId / visibleBotName 生产，而这两个函数只认 VisibleBotIds —— 一份只有 ownership.ts 能签发的可见集合
 * （resolveOrcaScope / loadVisibleBotIds / visibleBotIdsOf / assertOrcaBotCapability）。
 * 因此 `new Set([botId])` 之类的「自己给自己授权」过不了 typecheck，在别处断言成这些类型过不了 oa/no-brand-cast。
 */
declare const visibleBotIdBrand: unique symbol;
declare const visibleBotNameBrand: unique symbol;
declare const visibleBotIdsBrand: unique symbol;

export type VisibleBotId = string & { readonly [visibleBotIdBrand]: true };
export type VisibleBotName = string & { readonly [visibleBotNameBrand]: true };
/** 某个 viewer 能看到（view）的 Bot id 集合；只有 ownership.ts 能签发 */
export type VisibleBotIds = ReadonlySet<string> & { readonly [visibleBotIdsBrand]: true };

/** 无权查看的 Bot 对外统一占位名 */
export const HIDDEN_VISIBLE_BOT_NAME: VisibleBotName = "Orca Bot" as VisibleBotName;

/** 非空 DTO 字段里「Bot 不可见」的空串占位编码（与既有前端约定一致） */
export const HIDDEN_VISIBLE_BOT_ID: VisibleBotId = "" as VisibleBotId;

type VisibleBotSource = { botIds: VisibleBotIds } | VisibleBotIds;

function covers(visible: VisibleBotSource, botId: string): boolean {
  return ("botIds" in visible ? visible.botIds : visible).has(botId);
}

/** 观众可见的 Bot id：viewer 的可见集合覆盖该 Bot 时返回原 id，否则 null */
export function visibleBotId(visible: VisibleBotSource, botId: string | null | undefined): VisibleBotId | null {
  return botId && covers(visible, botId) ? (botId as VisibleBotId) : null;
}

/** 观众可见的 Bot 显示名：可见性判断同 visibleBotId，不可见时连名称一起隐藏为 null */
export function visibleBotName(visible: VisibleBotSource, botId: string | null | undefined, name: string | null | undefined): VisibleBotName | null {
  return botId && name && covers(visible, botId) ? (name as VisibleBotName) : null;
}
