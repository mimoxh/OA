import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";

export const COMPANY_NAME_MAX = 60;

// AppSetting 没有存值的列，名称写在 key 里：「company-name:<名称>」，最多一行。
// 前缀用连字符：startsWith 会变成 SQL 的 LIKE，下划线在其中是通配符
const PREFIX = "company-name:";

/** 打印件抬头用的公司名称，没有设置时为 null */
export async function getCompanyName(client: DbClient): Promise<string | null> {
  const row = await client.appSetting.findFirst({ where: { key: { startsWith: PREFIX } }, orderBy: { updatedAt: "desc" }, select: { key: true } });
  return row?.key.slice(PREFIX.length) || null;
}

/** name 为空时清除。调用方负责检查权限与长度，并放在事务里 */
export async function setCompanyName(client: DbClient, userId: string, name: string) {
  await client.appSetting.deleteMany({ where: { key: { startsWith: PREFIX } } });
  if (name) await client.appSetting.create({ data: { key: PREFIX + name, enabled: true, updatedById: userId } });
  await audit(client, { userId, action: "update", entityType: "company", entityId: "name", detail: name || "已清空" });
}
