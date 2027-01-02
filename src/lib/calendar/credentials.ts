import "server-only";
import { randomBytes, randomInt } from "node:crypto";
import type { DbClient } from "@/lib/db";
import { getDisabledApps } from "@/lib/apps-store";
import { loadUserAccess } from "@/lib/auth/access";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { hasPermission } from "@/lib/permissions";
import { audit } from "@/lib/services/notify";
import type { ServiceActor } from "@/lib/oa/calendar-service";
import { DEVICE_LABEL_MAX } from "./shared";

/** 去掉 0/O、1/I/L 这些容易看错的字符 */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const GROUPS = 5;
const MAX_DEVICES = 20;
const TOUCH_MS = 5 * 60_000;

export type CredentialKind = "CALDAV" | "ICS";

/** 用户可能漏掉连字符、打成小写，按去掉这些差别后的内容比对 */
const canonical = (secret: string) => secret.replace(/[\s-]/g, "").toUpperCase();
/** 两种凭据用不同前缀求哈希，不能互换使用 */
const hashOf = (kind: CredentialKind, secret: string) => hashInboundToken(`calendar:${kind}:${kind === "CALDAV" ? canonical(secret) : secret}`);

function generate(kind: CredentialKind): string {
  if (kind === "ICS") return randomBytes(32).toString("base64url");
  return Array.from({ length: GROUPS }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")).join("-");
}

/** 生成同步密码或订阅令牌；明文只在这次返回，库里只有哈希和末 4 位。订阅令牌每人一个，重新生成时旧的立即失效 */
export async function issueCredential(client: DbClient, user: ServiceActor, kind: CredentialKind, label: string): Promise<{ id: string; secret: string }> {
  const name = label.trim();
  if (!name) throw new Error("请填写设备名称");
  if (name.length > DEVICE_LABEL_MAX) throw new Error(`设备名称不能超过 ${DEVICE_LABEL_MAX} 字`);
  const active = { userId: user.id, kind, revokedAt: null };
  if (kind === "ICS") await client.calendarDeviceCredential.updateMany({ where: active, data: { revokedAt: new Date() } });
  else if ((await client.calendarDeviceCredential.count({ where: active })) >= MAX_DEVICES) throw new Error(`最多连接 ${MAX_DEVICES} 台设备，请先撤销不用的`);
  const secret = generate(kind);
  const row = await client.calendarDeviceCredential.create({ data: { userId: user.id, kind, label: name, tokenHash: hashOf(kind, secret), tokenHint: secret.slice(-4) } });
  await audit(client, { entityType: "calendar_device", entityId: row.id, action: "issue_key", detail: kind === "ICS" ? "生成日历订阅链接" : `生成日历同步密码「${name}」`, userId: user.id });
  return { id: row.id, secret };
}

/** 换一个新密码，旧的立即失效 */
export async function rotateCredential(client: DbClient, user: ServiceActor, id: string): Promise<{ id: string; secret: string }> {
  const row = await client.calendarDeviceCredential.findFirst({ where: { id, userId: user.id, kind: "CALDAV", revokedAt: null } });
  if (!row) throw new Error("设备不存在或已撤销");
  const secret = generate("CALDAV");
  await client.calendarDeviceCredential.update({ where: { id }, data: { tokenHash: hashOf("CALDAV", secret), tokenHint: secret.slice(-4), lastUsedAt: null, lastClient: null } });
  await audit(client, { entityType: "calendar_device", entityId: id, action: "rotate_token", detail: `重置日历同步密码「${row.label}」`, userId: user.id });
  return { id, secret };
}

export async function revokeCredential(client: DbClient, user: ServiceActor, id: string): Promise<void> {
  const row = await client.calendarDeviceCredential.findFirst({ where: { id, userId: user.id, revokedAt: null } });
  if (!row) throw new Error("设备不存在或已撤销");
  await client.calendarDeviceCredential.update({ where: { id }, data: { revokedAt: new Date() } });
  await audit(client, { entityType: "calendar_device", entityId: id, action: "revoke", detail: row.kind === "ICS" ? "停用日历订阅链接" : `撤销日历同步密码「${row.label}」`, userId: user.id });
}

export type CalendarUser = ServiceActor & { email: string };

/** 按 id 取出仍可使用日历的成员：在职、有 OA 权限、应用启用 */
export async function loadCalendarUser(client: DbClient, userId: string): Promise<CalendarUser | null> {
  const u = await client.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, active: true, isBot: true, departmentId: true } });
  if (!u?.active || u.isBot) return null;
  const access = await loadUserAccess(client, userId);
  if (!access || !hasPermission(access.permissions, "oa:view") || (await getDisabledApps(client)).has("oa")) return null;
  return { id: u.id, name: u.name, email: u.email, departmentId: u.departmentId, permissions: access.permissions, dataScopes: access.dataScopes };
}

/**
 * 校验同步密码或订阅令牌，每次请求都重新检查账号与权限，撤销和停用立即生效。
 * email 只在同步密码时给出，必须与密码所属成员一致。OA 登录密码从不参与比对。
 */
export async function authenticateCredential(client: DbClient, kind: CredentialKind, secret: string, opts: { email?: string; userAgent?: string | null; now?: Date } = {}): Promise<CalendarUser | null> {
  if (!secret || secret.length > 200) return null;
  const row = await client.calendarDeviceCredential.findUnique({ where: { tokenHash: hashOf(kind, secret) } });
  if (!row || row.kind !== kind || row.revokedAt) return null;
  const user = await loadCalendarUser(client, row.userId);
  if (!user || (opts.email !== undefined && user.email.toLowerCase() !== opts.email.trim().toLowerCase())) return null;
  const now = opts.now ?? new Date();
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > TOUCH_MS) {
    const lastClient = opts.userAgent?.replace(/[^\x20-\x7e]/g, "").slice(0, 60) || null;
    await client.calendarDeviceCredential.updateMany({ where: { id: row.id, revokedAt: null }, data: { lastUsedAt: now, lastClient } });
  }
  return user;
}
