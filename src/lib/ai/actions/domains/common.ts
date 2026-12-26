/**
 * 各业务域动作共用的小工具：权限 / 应用启停校验、名称解析、时间格式化。
 */
import { format } from "date-fns";
import { z } from "zod";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import { CollabRequestError } from "@/lib/docs/collab-errors";
import { DocPatchError } from "@/lib/docs/patch";
import { DocServiceError } from "@/lib/docs/service";
import { DatabaseError } from "@/lib/docs/database/schema-json";
import { CellInputError } from "@/lib/docs/database/typed-input";
import { TaskAttachmentError } from "@/lib/pms/task-attachments";
import { ToolDenied } from "../../tools/context";
import type { ActionContext } from "../types";

export { ToolDenied };

export const MAX_LIMIT = 50;

export function allowed(ctx: ActionContext, perm: Permission, app: ModuleKey): boolean {
  return !ctx.disabledApps.has(app) && hasPermission(ctx.user.permissions, perm);
}

/** 应用停用或缺少权限点时拒绝（原因返回给模型） */
export function requireAccess(ctx: ActionContext, perm: Permission, app: ModuleKey, label: string, verb = "查看") {
  if (ctx.disabledApps.has(app)) throw new ToolDenied(`「${label}」应用已停用`);
  if (!hasPermission(ctx.user.permissions, perm)) throw new ToolDenied(`当前用户没有「${label}」的${verb}权限`);
}

export const inChat = (ctx: ActionContext) => !!ctx.chat;

/** 业务服务层动作的执行身份：提问人本人 */
export function actorOf(ctx: ActionContext) {
  const u = ctx.user;
  return { id: u.id, name: u.name, permissions: u.permissions, dataScopes: u.dataScopes, departmentId: u.departmentId };
}

export const limitField = (def = 10, max = MAX_LIMIT) => z.number().int().min(1).max(max).optional().describe(`返回条数，默认 ${def}，最多 ${max}`);
export const limitOf = (v: number | undefined, def = 10, max = MAX_LIMIT) => Math.min(max, Math.max(1, v ?? def));

export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
export const clip = (s: string | null | undefined, n = 160) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
export const dateText = (d: Date | null | undefined) => (d ? format(d, "yyyy-MM-dd") : null);
export const timeText = (d: Date | null | undefined) => (d ? format(d, "yyyy-MM-dd HH:mm") : null);
export const names = (list: string[]) => (list.length ? list.join("、") : "无");

export function snippet(text: string, q: string, len = 160) {
  const t = text.replace(/\s+/g, " ").trim();
  const i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
  const start = i > 40 ? i - 40 : 0;
  return (start > 0 ? "…" : "") + t.slice(start, start + len) + (t.length > start + len ? "…" : "");
}

/** 从候选里按「id / 编号 / 名称精确 / 唯一的名称包含」挑出一个；多个或没有时给出可读的提示 */
export function pickOne<T extends { id: string; name: string; code?: string | null }>(rows: T[], q: string, what: string, hint = ""): T {
  const exact = rows.filter((r) => r.id === q || r.code === q || r.name === q);
  if (exact.length === 1) return exact[0];
  if (!exact.length && rows.length === 1) return rows[0];
  if (rows.length > 1) throw new ToolDenied(`匹配到多个${what}：${names(rows.slice(0, 8).map((r) => r.name))}，请指定其中一个`);
  throw new ToolDenied(`没有找到你可见的${what}「${q}」${hint ? `。${hint}` : ""}`);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** YYYY-MM-DD（截止日期等）：返回原样字符串，交给业务服务按页面同样的方式解析 */
export function dateInput(raw: string | null | undefined, label: string): string | null | undefined {
  if (raw === undefined) return undefined;
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (!DATE_RE.test(s) || Number.isNaN(Date.parse(s))) throw new ToolDenied(`${label}格式应为 YYYY-MM-DD`);
  return s;
}

/** YYYY-MM-DD / YYYY-MM-DD HH:mm / ISO 8601；不带时区按服务器本地时间 */
export function timeInput(raw: string | null | undefined, label: string): Date | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (!DATETIME_RE.test(s)) throw new ToolDenied(`${label}格式应为 YYYY-MM-DD HH:mm`);
  const d = DATE_RE.test(s) ? new Date(`${s}T00:00:00`) : new Date(s.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) throw new ToolDenied(`${label}不是有效的时间`);
  return d;
}

/** 按姓名 / 邮箱 / id 匹配一位在职成员；「我」「自己」为提问人本人 */
export async function resolveUser(ctx: ActionContext, raw: string, label = "成员"): Promise<{ id: string; name: string }> {
  const q = raw.trim();
  if (!q) throw new ToolDenied(`请提供${label}`);
  if (["我", "自己", "本人", "me", "myself"].includes(q.toLowerCase())) return { id: ctx.user.id, name: ctx.user.name };
  const rows = await ctx.client.user.findMany({
    where: { active: true, isBot: false, OR: [{ id: q }, { email: q }, { name: q }, { name: { contains: q } }] },
    take: 6,
    select: { id: true, name: true, email: true, department: { select: { name: true } } },
  });
  const exact = rows.filter((r) => r.id === q || r.email === q || r.name === q);
  const pick = exact.length === 1 ? exact[0] : !exact.length && rows.length === 1 ? rows[0] : null;
  if (!pick) {
    if (!rows.length) throw new ToolDenied(`没有找到${label}「${q}」，请确认姓名`);
    const hint = (exact.length ? exact : rows).map((r) => (r.department ? `${r.name}（${r.department.name}）` : r.name));
    throw new ToolDenied(`${label}「${q}」匹配到多位成员：${names(hint)}，请向用户确认是哪一位`);
  }
  return { id: pick.id, name: pick.name };
}

/** 业务服务抛出的业务错误（普通 Error，如「只有项目成员可以…」）：原因返回给模型 / 卡片，不当作程序错误 */
export function isBusinessError(e: unknown): e is Error {
  if (e instanceof ToolDenied || e instanceof DatabaseError || e instanceof CellInputError || e instanceof TaskAttachmentError) return true;
  if (!(e instanceof Error) || (e as { code?: unknown }).code !== undefined) return false;
  return Object.getPrototypeOf(e) === Error.prototype || e instanceof DocServiceError || e instanceof DocPatchError || e instanceof CollabRequestError;
}

export async function asDenied<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ToolDenied) throw e;
    if (isBusinessError(e)) throw new ToolDenied(e.message);
    throw e;
  }
}
