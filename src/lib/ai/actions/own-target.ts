/**
 * 这次动作是否只影响本人独占的对象，用来判断个人信任策略（免确认）能不能用。
 *
 * 大多数动作在 prepare 里就知道目标是谁的，直接返回 ownTarget。日程的两个动作没有返回，在这里按库里和外部日历里的参会人判断。
 */
import { PHONE } from "@/lib/calendar/outbox";
import { isImported } from "@/lib/calendar/visibility";
import type { ActionContext, ActionPlan } from "./types";

/**
 * 日程只有本人参与。外部日历里的参会人不会进 OA，只留在原始 ICS 里；改动写回后对方日历可能通知他们，所以也算涉及他人。
 * 导入的日程还没取到原始 ICS 时无从判断，按涉及他人处理。
 */
async function isOwnEvent(ctx: ActionContext, eventId: string): Promise<boolean> {
  const ev = await ctx.client.calendarEvent.findFirst({
    where: { id: eventId, deletedAt: null, organizerId: ctx.user.id, attendees: { none: { userId: { not: ctx.user.id } } } },
    select: { sourceAccountId: true, syncLinks: { where: { account: { provider: { not: PHONE } } }, select: { remoteIcs: true } } },
  });
  if (!ev) return false;
  // ICS 长行会折行，先接回去再找
  return ev.syncLinks.every(({ remoteIcs }) => (remoteIcs === null ? !isImported(ev) : !/^ATTENDEE[;:]/im.test(remoteIcs.replace(/\r?\n[ \t]/g, ""))));
}

export async function isOwnTarget(ctx: ActionContext, actionName: string, plan: ActionPlan): Promise<boolean> {
  if (plan.ownTarget !== undefined) return plan.ownTarget;
  if (actionName === "calendar_create_event") {
    const { attendees } = plan.payload as { attendees?: unknown };
    return Array.isArray(attendees) && attendees.length === 0;
  }
  if (actionName === "calendar_update_event") {
    const { eventId, patch } = plan.payload as { eventId?: string; patch?: { addAttendeeIds?: string[] } };
    if (!eventId || patch?.addAttendeeIds?.length) return false;
    return isOwnEvent(ctx, eventId);
  }
  return false;
}
