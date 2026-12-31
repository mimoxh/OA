/** 触发器配置的校验与下一次计划时间。时间按配置里的时区计算，算法与助手的定时任务共用 */
import "server-only";
import { z } from "zod";
import { PROACTIVE_DEFAULT_TIMEZONE, isValidTimeZone, nextRunAfter, parseTimeOfDay, parseZonedDateTime } from "@/lib/ai/agent-proactive-shared";
import type { DbClient } from "@/lib/db";
import { WORKFLOW_EVENT_TYPES } from "./events";

export const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;

const timezone = z.string().default(PROACTIVE_DEFAULT_TIMEZONE).refine(isValidTimeZone, "时区不正确");
const timeOfDay = z.string().refine((s) => parseTimeOfDay(s) !== null, "时间格式应为 HH:mm");

const scheduleSchema = z.discriminatedUnion("schedule", [
  // 不带时区的时间按 timezone 理解，统一存成 ISO
  z.object({ schedule: z.literal("ONCE"), runAt: z.string(), timezone }).transform((c, ctx) => {
    const at = parseZonedDateTime(c.runAt, c.timezone);
    if (at) return { ...c, runAt: at.toISOString() };
    ctx.addIssue({ code: "custom", message: "执行时间不正确" });
    return z.NEVER;
  }),
  z.object({ schedule: z.literal("DAILY"), timeOfDay, timezone }),
  z.object({ schedule: z.literal("WEEKLY"), timeOfDay, weekdays: z.array(z.int().min(1).max(7)).min(1, "请至少选择一天"), timezone }),
  z.object({ schedule: z.literal("INTERVAL"), intervalMinutes: z.int().min(MIN_INTERVAL_MINUTES, `间隔不能少于 ${MIN_INTERVAL_MINUTES} 分钟`).max(MAX_INTERVAL_MINUTES, "间隔不能超过 7 天"), timezone }),
]);
const eventSchema = z.object({ event: z.enum(WORKFLOW_EVENT_TYPES, "不支持的事件") });

export type ScheduleConfig = z.output<typeof scheduleSchema>;
export type TriggerInput = { kind: "SCHEDULE"; config: z.input<typeof scheduleSchema> } | { kind: "EVENT"; config: z.input<typeof eventSchema> };

/** 校验并整理成要保存的配置；不合法时返回问题说明 */
export function parseTriggerConfig(kind: string, config: unknown): { ok: true; config: ScheduleConfig | z.output<typeof eventSchema> } | { ok: false; message: string } {
  const schema = kind === "SCHEDULE" ? scheduleSchema : kind === "EVENT" ? eventSchema : null;
  if (!schema) return { ok: false, message: "触发方式不正确" };
  const parsed = schema.safeParse(config);
  return parsed.success ? { ok: true, config: parsed.data } : { ok: false, message: parsed.error.issues[0].message };
}

/** 库里的定时配置；无法识别时为 null */
export function readSchedule(configJson: string): ScheduleConfig | null {
  try {
    return scheduleSchema.safeParse(JSON.parse(configJson)).data ?? null;
  } catch {
    return null;
  }
}

/** 严格晚于 after 的下一次；anchor 为上一次计划时间，间隔触发据此保持步长。不再触发时为 null */
export function nextScheduledAt(config: ScheduleConfig, after: Date, anchor: Date | null = null): Date | null {
  return nextRunAfter(
    {
      scheduleKind: config.schedule,
      runAt: config.schedule === "ONCE" ? new Date(config.runAt) : null,
      timeOfDay: "timeOfDay" in config ? config.timeOfDay : null,
      weekdays: "weekdays" in config ? config.weekdays : [],
      intervalMinutes: "intervalMinutes" in config ? config.intervalMinutes : null,
      timezone: config.timezone,
    },
    after,
    anchor,
  );
}

/** 流程重新启用时从 now 起重排：停用期间的计划不算错过，已经过期的一次性计划停用 */
export async function rescheduleTriggers(tx: DbClient, workflowId: string, now: Date): Promise<void> {
  const triggers = await tx.workflowTrigger.findMany({ where: { workflowId, kind: "SCHEDULE", enabled: true }, select: { id: true, configJson: true } });
  for (const t of triggers) {
    const config = readSchedule(t.configJson);
    const next = config && nextScheduledAt(config, now);
    await tx.workflowTrigger.update({ where: { id: t.id }, data: { nextRunAt: next, lockedUntil: null, enabled: next !== null } });
  }
}
