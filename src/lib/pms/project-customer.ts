/** 项目关联客户的权限与可选列表：不依赖 next/*，页面、服务与测试共用。 */
import type { DbClient } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { customerScopeWhere } from "@/lib/auth/data-scope";
import { getDisabledApps } from "@/lib/apps-store";
import { hasPermission } from "@/lib/permissions";

export const PROJECT_CUSTOMER_DENIED = "你没有 CRM 查看权限，不能关联客户";
export const PROJECT_CUSTOMER_CRM_OFF = "「CRM 客户」应用已停用，不能修改关联客户";
export const PROJECT_CUSTOMER_OUTSIDE = "客户不存在或不在你的数据范围内";

type CustomerActor = ScopeSubject & { permissions: readonly string[] };

async function linkDeniedReason(client: DbClient, user: CustomerActor): Promise<string | null> {
  if ((await getDisabledApps(client)).has("crm")) return PROJECT_CUSTOMER_CRM_OFF;
  if (!hasPermission(user.permissions, "crm:view")) return PROJECT_CUSTOMER_DENIED;
  return null;
}

export async function canLinkProjectCustomer(client: DbClient, user: CustomerActor): Promise<boolean> {
  return (await linkDeniedReason(client, user)) === null;
}

/** null 表示没有 CRM 客户查看权；有权限时只下发本人数据范围内的客户。 */
export async function loadProjectCustomerOptions(client: DbClient, user: CustomerActor): Promise<{ id: string; name: string }[] | null> {
  if (!(await canLinkProjectCustomer(client, user))) return null;
  return client.customer.findMany({
    where: await customerScopeWhere(client, user),
    select: { id: true, name: true },
    orderBy: { code: "asc" },
  });
}

/** customerId 为 null 表示改成内部项目；关联与清空都要求 CRM 应用启用且有 crm:view。 */
export async function assertProjectCustomer(client: DbClient, user: CustomerActor, customerId: string | null): Promise<void> {
  const denied = await linkDeniedReason(client, user);
  if (denied) throw new Error(denied);
  if (customerId === null) return;
  const found = await client.customer.count({ where: { AND: [{ id: customerId }, await customerScopeWhere(client, user)] } });
  if (!found) throw new Error(PROJECT_CUSTOMER_OUTSIDE);
}
