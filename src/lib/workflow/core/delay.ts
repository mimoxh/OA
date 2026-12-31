/** 等待节点的配置与目标时刻，校验、编辑器与执行器共用。时刻一律按 DEFAULT_TIME_ZONE 理解，不读取本机时区 */
import { DEFAULT_TIME_ZONE, formatDate, parseDate } from "./expression/date";

const DAY_MS = 86_400_000;
export const DELAY_UNITS = { minute: { label: "分钟", ms: 60_000 }, hour: { label: "小时", ms: 3_600_000 }, day: { label: "天", ms: DAY_MS } } as const;
export type DelayUnit = keyof typeof DELAY_UNITS;
export const MAX_DELAY_DAYS = 30;
export const MAX_DELAY_MS = MAX_DELAY_DAYS * DAY_MS;

export type DelayConfig =
  | { mode: "duration"; amount: number; unit: DelayUnit }
  /** until 直接写时刻（2026-05-01 09:30），或写一段表达式，结果为日期文本或毫秒时间戳 */
  | { mode: "until"; until: string };

/** 求值之后的配置：until 为时刻的文本或时间戳 */
export type DelayInput = Extract<DelayConfig, { mode: "duration" }> | { mode: "until"; until: unknown };

/** until 是直接写的时刻，不是表达式 */
export const isFixedTime = (until: string): boolean => parseDate(until) !== null;

const TOO_LONG = `最长 ${MAX_DELAY_DAYS} 天`;

/** 不求值就能看出的配置问题，没有则为 null */
export function delayProblem(config: DelayConfig): string | null {
  if (config.mode === "until") return config.until.trim() ? null : "请填写等到什么时候";
  if (!Number.isInteger(config.amount) || config.amount <= 0) return "等待时长须为正整数";
  return config.amount * DELAY_UNITS[config.unit].ms > MAX_DELAY_MS ? `等待时长${TOO_LONG}` : null;
}

/** 一句话说明等多久，节点卡片与送审单共用。时刻是写死的文本时去掉引号 */
export function delayRule(config: DelayConfig): string {
  if (config.mode === "duration") return `等待 ${config.amount} ${DELAY_UNITS[config.unit].label}`;
  const until = config.until.trim().replace(/^(["'])(.*)\1$/, "$2");
  return until ? `等到 ${until}（${DEFAULT_TIME_ZONE}）` : "还没有填写等到什么时候";
}

const format = (ms: number, pattern: string) => (formatDate(ms, pattern, DEFAULT_TIME_ZONE) as { text: string }).text;
/** 给人看的时刻 */
export const delayText = (ms: number): string => format(ms, "YYYY-MM-DD HH:mm:ss");
/** 带时区偏移的时刻，后续节点的 date() 能直接用。中国时间固定为 +08:00 */
export const delayIso = (ms: number): string => `${format(ms, "YYYY-MM-DDTHH:mm:ss")}+08:00`;

/** 从 now 起等到哪一刻（时间戳），或算不出、不允许的原因 */
export function delayTarget(input: DelayInput, now: number): { target: number } | { problem: string } {
  if (input.mode === "duration") {
    const problem = delayProblem(input);
    return problem ? { problem } : { target: now + input.amount * DELAY_UNITS[input.unit].ms };
  }
  const { until } = input;
  const target = typeof until === "string" || typeof until === "number" ? parseDate(until) : null;
  if (target === null) return { problem: "认不出要等到的时刻，应为 2026-05-01 09:30 这样的日期文本，或毫秒时间戳" };
  if (target < now) return { problem: `要等到的时刻 ${delayText(target)} 已经过去` };
  return target - now > MAX_DELAY_MS ? { problem: `要等到的时刻 ${delayText(target)} 太远，等待${TOO_LONG}` } : { target };
}
