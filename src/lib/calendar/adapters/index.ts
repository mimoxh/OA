import "server-only";
import { isProvider } from "../shared";
import { CalendarSyncError } from "../sync-error";
import { createCaldavAdapter } from "./caldav";
import type { CalendarAdapter } from "./types";

const caldav = createCaldavAdapter();

/** 按服务商取适配器。二期的服务商在这里登记 */
export function adapterFor(provider: string): CalendarAdapter {
  if (!isProvider(provider)) throw new CalendarSyncError("INVALID");
  return caldav;
}
