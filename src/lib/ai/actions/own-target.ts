/**
 * 这次动作是否只影响本人独占的对象，用来判断个人信任策略（免确认）能不能用。
 *
 * 大多数动作在 prepare 里就知道目标是谁的，直接返回 ownTarget。日程的两个动作没有返回，在这里按库里的参会人判断。
 */
import type { ActionContext, ActionPlan } from "./types";

export async function isOwnTarget(ctx: ActionContext, actionName: string, plan: ActionPlan): Promise<boolean> {
  if (plan.ownTarget !== undefined) return plan.ownTarget;
  if (actionName === "calendar_create_event") {
    const { attendees } = plan.payload as { attendees?: unknown };
    return Array.isArray(attendees) && attendees.length === 0;
  }
  if (actionName === "calendar_update_event") {
    const { eventId, patch } = plan.payload as { eventId?: string; patch?: { addAttendeeIds?: string[] } };
    if (!eventId || patch?.addAttendeeIds?.length) return false;
    return !!(await ctx.client.calendarEvent.findFirst({ where: { id: eventId, organizerId: ctx.user.id, attendees: { none: { userId: { not: ctx.user.id } } } }, select: { id: true } }));
  }
  return false;
}
