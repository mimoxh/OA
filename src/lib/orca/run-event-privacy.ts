/** BOT_LED 事项事件的历史归属判定（纯函数，不依赖 next/db）。 */
import { BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX } from "./v3/bot-led";
import { BOT_LED_HANDOFF_EVENT_TITLE, DISPATCH_CONFIG_EVENT_TITLE_PREFIX, DISPATCH_NOW_EVENT_TITLE_PREFIX } from "./v3/round";

export { DISPATCH_CONFIG_EVENT_TITLE_PREFIX, DISPATCH_NOW_EVENT_TITLE_PREFIX } from "./v3/round";

type Payload = Record<string, unknown>;

function parsePayload(raw: string | null): Payload {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Payload : {};
  } catch {
    return {};
  }
}

/**
 * 按时间顺序重放新一轮派单 / 交接标记，判定每条事件是否携带 BOT_LED 事项私有内容及其历史所属 Bot。
 * 返回数组与 events 一一对应；botId 为 null 表示无法可靠归属，读取侧必须按不可见处理。
 */
export function classifyRunItemEvents(
  run: { workMode: string; assignedBotId: string },
  events: { kind: string; title: string; payloadJson: string | null; actorBotId: string | null; actorUserId: string | null }[],
): { itemEvent: boolean; decision: boolean; botId: string | null }[] {
  let epoch: { botLed: boolean | null; botId: string | null } = { botLed: null, botId: null };
  return events.map((e) => {
    const payload = parsePayload(e.payloadJson);
    const handoff = e.kind === "status_note" && e.title === BOT_LED_HANDOFF_EVENT_TITLE;
    const sync = e.kind === "status_note" && e.title.startsWith(BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX);
    const decision = e.kind === "plan_feedback" || e.kind === "plan_approved";
    const legacyRoundStart = e.kind === "status_note" && !!e.actorUserId
      && (e.title.startsWith(DISPATCH_NOW_EVENT_TITLE_PREFIX) || e.title.startsWith(DISPATCH_CONFIG_EVENT_TITLE_PREFIX));
    const roundStart = payload.roundStart === true || legacyRoundStart;
    if (roundStart) {
      epoch = { botLed: payload.workMode === "BOT_LED", botId: e.actorBotId };
    }
    if (handoff) {
      epoch = {
        botLed: true,
        botId: typeof payload.itemBotId === "string" ? payload.itemBotId : e.actorBotId ?? epoch.botId,
      };
    }
    const marked = payload.hasPrivateItemDetail === true || typeof payload.itemBotId === "string";
    const itemEvent = marked || handoff || sync || (decision && (epoch.botLed ?? run.workMode === "BOT_LED"));
    const botId = (typeof payload.itemBotId === "string" ? payload.itemBotId : null)
      ?? ((handoff || sync) ? e.actorBotId : null)
      ?? (epoch.botLed === null
        ? (run.workMode === "BOT_LED" ? run.assignedBotId : null)
        : epoch.botLed ? epoch.botId : null);
    return { itemEvent, decision, botId };
  });
}
