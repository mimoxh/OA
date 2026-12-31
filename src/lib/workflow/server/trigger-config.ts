/** 触发器配置与事件条件的校验、下一次计划时间。时间按配置里的时区计算；每月与 cron 见 core/cron.ts，其余算法与助手的定时任务共用 */
import "server-only";
import { z } from "zod";
import { PROACTIVE_DEFAULT_TIMEZONE, isValidTimeZone, nextRunAfter, parseTimeOfDay, parseZonedDateTime } from "@/lib/ai/agent-proactive-shared";
import type { DbClient } from "@/lib/db";
import { MIN_INTERVAL_MINUTES, cronProblem, monthlyCron, nextCronTimes, normalizeCron } from "../core/cron";
import { CONDITION_ENUMS, CONDITION_OPS, CONDITION_VALUE_MAX, MAX_CONDITIONS, OPS_OF_KIND, conditionFields, opNeedsValue, type ConditionField, type TriggerCondition, type WorkflowEventType } from "../definitions-shared";
import { WORKFLOW_EVENT_TYPES } from "./events";

const MAX_INTERVAL_MINUTES = 7 * 24 * 60;

const timezone = z.string().default(PROACTIVE_DEFAULT_TIMEZONE).refine(isValidTimeZone, "时区不正确");
const timeOfDay = z.string().refine((s) => parseTimeOfDay(s) !== null, "时间格式应为 HH:mm");

const DAY_MESSAGE = "日期应为 1–31 或最后一天";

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
  z.object({ schedule: z.literal("MONTHLY"), timeOfDay, day: z.union([z.literal("last"), z.int(DAY_MESSAGE).min(1, DAY_MESSAGE).max(31, DAY_MESSAGE)], DAY_MESSAGE), timezone }),
  z.object({
    schedule: z.literal("CRON"),
    expression: z
      .string()
      .max(200, "cron 表达式过长")
      .transform(normalizeCron)
      .superRefine((s, ctx) => {
        const message = cronProblem(s);
        if (message) ctx.addIssue({ code: "custom", message });
      }),
    timezone,
  }),
  z.object({ schedule: z.literal("INTERVAL"), intervalMinutes: z.int().min(MIN_INTERVAL_MINUTES, `间隔不能少于 ${MIN_INTERVAL_MINUTES} 分钟`).max(MAX_INTERVAL_MINUTES, "间隔不能超过 7 天"), timezone }),
]);
const eventSchema = z.object({ event: z.enum(WORKFLOW_EVENT_TYPES, "不支持的事件") });

export type ScheduleConfig = z.output<typeof scheduleSchema>;
export type TriggerInput = { /** 每次触发都传入的运行输入 */ fixedInput?: Record<string, unknown> | null } & (
  | { kind: "SCHEDULE"; config: z.input<typeof scheduleSchema> }
  | { kind: "EVENT"; config: z.input<typeof eventSchema>; conditions?: TriggerCondition[] }
);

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

const conditionSchema = z.strictObject({ field: z.string(), op: z.enum(Object.keys(CONDITION_OPS) as (keyof typeof CONDITION_OPS)[]), value: z.string().max(CONDITION_VALUE_MAX).optional() });

/** 只接受「字段、关系、值」的列表，字段与关系须适用于这类事件 */
export function parseConditions(event: WorkflowEventType, raw: unknown): { ok: true; conditions: TriggerCondition[] } | { ok: false; message: string } {
  const parsed = z.array(conditionSchema).max(MAX_CONDITIONS).safeParse(raw ?? []);
  if (!parsed.success) return { ok: false, message: Array.isArray(raw) && raw.length > MAX_CONDITIONS ? `条件最多 ${MAX_CONDITIONS} 条` : "条件的格式不正确" };
  const fields = conditionFields(event);
  const conditions: TriggerCondition[] = [];
  for (const [i, { field, op, value }] of parsed.data.entries()) {
    const fail = (reason: string) => ({ ok: false as const, message: `第 ${i + 1} 条条件${reason}` });
    const known = fields.find((f) => f.key === field);
    if (!known) return fail("的字段不适用于这个事件");
    if (!OPS_OF_KIND[known.kind].includes(op)) return fail("的关系不适用于这个字段");
    if (!opNeedsValue(op)) {
      conditions.push({ field: known.key, op });
      continue;
    }
    if (!value?.trim()) return fail("没有填写值");
    const allowed = CONDITION_ENUMS[known.kind];
    if (allowed && !Object.hasOwn(allowed, value)) return fail("的值不正确");
    conditions.push({ field: known.key, op, value });
  }
  return { ok: true, conditions };
}

export type ConditionValues = Partial<Record<ConditionField, string | null>>;

/** 全部成立 */
export function meetsConditions(conditions: readonly TriggerCondition[], values: ConditionValues): boolean {
  return conditions.every(({ field, op, value = "" }) => {
    const actual = values[field] ?? null;
    switch (op) {
      case "eq":
        return actual === value;
      case "neq":
        return actual !== value;
      case "contains":
        return !!actual?.includes(value);
      case "not_contains":
        return !actual?.includes(value);
      case "empty":
        return !actual;
      case "not_empty":
        return !!actual;
    }
  });
}

/** 严格晚于 after 的下一次；anchor 为上一次计划时间，间隔触发据此保持步长。不再触发时为 null */
export function nextScheduledAt(config: ScheduleConfig, after: Date, anchor: Date | null = null): Date | null {
  if (config.schedule === "CRON") return nextCronTimes(config.expression, config.timezone, after, 1)[0] ?? null;
  if (config.schedule === "MONTHLY") return nextCronTimes(monthlyCron(config.timeOfDay, config.day), config.timezone, after, 1)[0] ?? null;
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

export const PREVIEW_COUNT = 5;

/** 接下来几次的时间，供保存前预览 */
export function upcomingTimes(config: ScheduleConfig, now: Date): Date[] {
  const times: Date[] = [];
  for (let last = now; times.length < PREVIEW_COUNT; last = times.at(-1)!) {
    const next = nextScheduledAt(config, last, times.length ? last : null);
    if (!next) break;
    times.push(next);
  }
  return times;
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
