/**
 * 记录级数据范围校验：详情页、写操作与跨模块入口（IM 业务群、引用卡片、搜索）共用。
 * 不依赖 next/*，可在 Server Action、API 路由与单元测试中调用。
 */
import type { DbClient } from "@/lib/db";
import {
  approvalScopeWhere,
  contactScopeWhere,
  customerScopeWhere,
  followUpScopeWhere,
  opportunityScopeWhere,
  projectScopeWhere,
  purchaseScopeWhere,
  salesScopeWhere,
  scopeUserIds,
  transportScopeWhere,
  type ScopeModule,
  type ScopeSubject,
} from "./data-scope";

export const OUT_OF_SCOPE_ERROR = "该数据不在你的数据范围内";

function ensure(ok: boolean) {
  if (!ok) throw new Error(OUT_OF_SCOPE_ERROR);
}

export async function canAccessCustomer(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.customer.count({ where: { AND: [{ id }, await customerScopeWhere(client, user)] } })) > 0;
}

export async function canAccessContact(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.contact.count({ where: { AND: [{ id }, await contactScopeWhere(client, user)] } })) > 0;
}

export async function canAccessOpportunity(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.opportunity.count({ where: { AND: [{ id }, await opportunityScopeWhere(client, user)] } })) > 0;
}

export async function canAccessFollowUp(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.followUp.count({ where: { AND: [{ id }, await followUpScopeWhere(client, user)] } })) > 0;
}

export async function canAccessPurchase(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.purchaseOrder.count({ where: { AND: [{ id }, await purchaseScopeWhere(client, user)] } })) > 0;
}

export async function canAccessSales(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.salesOrder.count({ where: { AND: [{ id }, await salesScopeWhere(client, user)] } })) > 0;
}

export async function canAccessApproval(client: DbClient, user: ScopeSubject, id: string, opts: { all: boolean }) {
  return (await client.approvalInstance.count({ where: { AND: [{ id }, await approvalScopeWhere(client, user, opts)] } })) > 0;
}

export async function canAccessProject(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.project.count({ where: { AND: [{ id }, await projectScopeWhere(client, user)] } })) > 0;
}

export async function canAccessTransport(client: DbClient, user: ScopeSubject, id: string) {
  return (await client.transportOrder.count({ where: { AND: [{ id }, await transportScopeWhere(client, user)] } })) > 0;
}

export const assertCustomerAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessCustomer(c, u, id));
export const assertContactAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessContact(c, u, id));
export const assertOpportunityAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessOpportunity(c, u, id));
export const assertFollowUpAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessFollowUp(c, u, id));
export const assertPurchaseAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessPurchase(c, u, id));
export const assertSalesAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessSales(c, u, id));
export const assertProjectAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessProject(c, u, id));
export const assertTransportAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessTransport(c, u, id));

// 任务可见性规则在 pms/task-access（经 pms/access 会循环依赖本文件），这里用动态引入绕开静态循环
export async function canAccessTask(client: DbClient, user: ScopeSubject, id: string) {
  const { taskVisibleWhere } = await import("@/lib/pms/task-access");
  return (await client.task.count({ where: { AND: [{ id }, await taskVisibleWhere(client, user)] } })) > 0;
}

export const assertTaskAccess = async (c: DbClient, u: ScopeSubject, id: string) => ensure(await canAccessTask(c, u, id));

/**
 * 指派负责人时校验：数据范围不是「全部」时，负责人必须是范围内的成员，
 * 避免把数据写到自己看不到的范围之外。
 */
export async function assertOwnerInScope(client: DbClient, user: ScopeSubject, m: ScopeModule, ownerId: string | null | undefined) {
  const ids = await scopeUserIds(client, user, m);
  if (!ids) return;
  if (!ownerId || !ids.includes(ownerId)) throw new Error("负责人只能选择你数据范围内的成员");
}
