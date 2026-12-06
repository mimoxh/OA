import { publish } from "@/lib/realtime/publish";
import { BASE_CHANGED_EVENT, REF_CHANGED_EVENT, type BaseChangedEvent, type BaseChangedPayload, type RefChangedEvent, type RefChangedPayload } from "@/lib/realtime/events";

/** 通知这些用户某张表的行有变化；调用方负责只传有权看到这些行的用户 */
export async function publishBaseChanged(userIds: string[], payload: BaseChangedPayload): Promise<void> {
  if (!userIds.length) return;
  const event: BaseChangedEvent = { type: BASE_CHANGED_EVENT, tableKind: payload.tableKind, tableRef: payload.tableRef, rowIds: payload.rowIds, at: new Date().toISOString() };
  await publish([{ userIds, event: { ...event } }]);
}

/** 通知这些用户某个被引用的业务对象有变化；事件里只带类型与 id，不带任何内容 */
export async function publishRefChanged(userIds: string[], ref: RefChangedPayload): Promise<void> {
  if (!userIds.length) return;
  const event: RefChangedEvent = { type: REF_CHANGED_EVENT, ref: { type: ref.type, id: ref.id }, at: new Date().toISOString() };
  await publish([{ userIds, event: { ...event } }]);
}
