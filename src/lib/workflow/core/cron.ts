/** 5 段 cron 与每月触发的时间计算，封装 cron-parser。cron-parser 体积较大，页面不要直接引用，用服务端算好的时间 */
import { CronExpressionParser, type CronExpression } from "cron-parser";
import { parseTimeOfDay, zonedParts } from "@/lib/ai/agent-proactive-shared";

export const MIN_INTERVAL_MINUTES = 5;
const MINUTE = 60_000;
const DAY = 86_400_000;

/** 每月 day 日，或最后一天。没有这一天的月份跳过 */
export function monthlyCron(timeOfDay: string, day: number | "last"): string {
  const { hour, minute } = parseTimeOfDay(timeOfDay)!;
  return `${minute} ${hour} ${day === "last" ? "L" : day} * *`;
}

export const normalizeCron = (expression: string) => expression.trim().replace(/\s+/g, " ");

function parse(expression: string, tz: string, currentDate: Date): CronExpression {
  const fields = normalizeCron(expression).split(" ");
  if (fields.length !== 5) throw new Error("须为 5 段");
  // H 由 cron-parser 随机取值，每次算出的时间都不同
  if (fields.some((f) => /(^|,)H/i.test(f))) throw new Error("不支持 H");
  return CronExpressionParser.parse(fields.join(" "), { tz, currentDate });
}

/** 不能保存的原因；可以保存时为 null */
export function cronProblem(expression: string): string | null {
  let parsed: CronExpression;
  try {
    parsed = parse(expression, "UTC", new Date());
  } catch {
    return "cron 表达式不正确，应为 5 段：分 时 日 月 周";
  }
  const minutes = parsed.fields.minute.values as number[];
  const hours = parsed.fields.hour.values as number[];
  const gaps = minutes.slice(1).map((m, i) => m - minutes[i]);
  // 相邻的两个小时（含 23 点到次日 0 点）之间
  if (hours.some((h) => hours.includes((h + 1) % 24))) gaps.push(60 - minutes.at(-1)! + minutes[0]);
  if (gaps.some((g) => g < MIN_INTERVAL_MINUTES)) return `cron 的执行间隔不能少于 ${MIN_INTERVAL_MINUTES} 分钟`;
  try {
    parsed.next();
    return null;
  } catch {
    return "按这个 cron 永远不会执行";
  }
}

/** 某时刻的墙上时间，当作 UTC 的毫秒数 */
const wallOf = (date: Date, tz: string) => {
  const p = zonedParts(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
};

/** 墙上时间落在夏令时跳过的时段里时，返回顺延后的时刻（2:30 → 3:30）；正常存在的时间返回 null */
function skippedAt(wall: number, tz: string): Date | null {
  const offsetAt = (t: number) => wallOf(new Date(t), tz) - Math.floor(t / 1000) * 1000;
  const [before, afterwards] = [offsetAt(wall - DAY), offsetAt(wall + DAY)];
  const shifted = new Date(wall - before);
  if (before === afterwards || wallOf(shifted, tz) === wall || wallOf(new Date(wall - afterwards), tz) === wall) return null;
  return shifted;
}

/**
 * 严格晚于 after 的 count 次执行时间，不够时有几次给几次。
 * 夏令时：跳过的时段里的时间顺延，不漏；重复的一小时里定点只算一次，按间隔的照常。
 */
export function nextCronTimes(expression: string, tz: string, after: Date, count: number): Date[] {
  const times: Date[] = [];
  try {
    const parsed = parse(expression, tz, after);
    let last = after;
    while (times.length < count) {
      const next = parsed.next().toDate();
      // cron-parser 会漏掉半小时夏令时（如 Lord Howe）里被跳过的时间，在两次之间补上
      for (const t of [...skippedBetween(expression, tz, last, next), next]) {
        if (t > last) times.push((last = t));
      }
    }
  } catch {
    // 表达式不正确，或以后不再执行
  }
  return times.slice(0, count);
}

function skippedBetween(expression: string, tz: string, from: Date, to: Date): Date[] {
  const found: Date[] = [];
  // 墙上时间没有夏令时，按 UTC 逐个列出；往前多看几小时，包含刚跳过的时段
  const walls = parse(expression, "UTC", new Date(wallOf(from, tz) - 3 * 60 * MINUTE));
  const end = wallOf(to, tz);
  for (let wall = walls.next().getTime(); wall < end; wall = walls.next().getTime()) {
    const t = skippedAt(wall, tz);
    if (t && t > from && t < to) found.push(t);
  }
  return found;
}
