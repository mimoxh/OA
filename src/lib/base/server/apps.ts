/**
 * BaseApp / BaseTable 的登记：内置应用（如项目管理）首次使用时幂等建档，之后按表引用查找。
 * 不依赖 next/*，可以在数据库事务与测试里直接使用。
 */
import type { BaseApp, BaseTable } from "@/generated/prisma/client";
import { BUILTIN_APP_TEMPLATES, isBuiltinAppKey, type BuiltinAppKey } from "@/lib/base/core/builtin-apps";
import { parseBaseTableRef, type BaseTableTemplate } from "@/lib/base/core/types";
import type { DbClient } from "@/lib/db";

export type BaseAppWithTables = BaseApp & { tables: BaseTable[] };
export type BaseTableWithApp = BaseTable & { app: BaseApp };

function isUniqueViolation(e: unknown) {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

const TABLE_ORDER = [{ sortOrder: "asc" }, { createdAt: "asc" }] as const;

function tableData(t: BaseTableTemplate, sortOrder: number) {
  return {
    key: t.key,
    name: t.name,
    icon: t.icon ?? null,
    source: t.source,
    entityKey: t.entityKey ?? null,
    // entity 表的系统字段由行源在代码里声明，库里只保存用户添加的扩展列
    fields: JSON.stringify(t.source === "native" ? t.fields : []),
    rowAcl: JSON.stringify(t.rowAcl ?? {}),
    sortOrder,
  };
}

function loadApp(client: DbClient, key: string) {
  return client.baseApp.findUnique({ where: { key }, include: { tables: { orderBy: [...TABLE_ORDER] } } });
}

/**
 * 确保内置应用及其各表已登记，可重复调用：只补建缺少的应用与表，
 * 不覆盖已存在记录的名称、图标、启用状态与扩展列。并发创建时只有一方成功，另一方复用同一条记录。
 */
export async function ensureBuiltinApp(client: DbClient, key: BuiltinAppKey): Promise<BaseAppWithTables> {
  if (!isBuiltinAppKey(key)) throw new Error(`未知的内置应用：${String(key)}`);
  const template = BUILTIN_APP_TEMPLATES[key];
  let app = await loadApp(client, key);
  if (!app) {
    try {
      await client.baseApp.create({
        data: {
          key: template.key,
          name: template.name,
          icon: template.icon,
          color: template.color,
          description: template.description ?? null,
          kind: template.kind,
          moduleKey: template.moduleKey ?? null,
          templateKey: template.key,
          templateVersion: template.version,
        },
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
    app = await loadApp(client, key);
    if (!app) throw new Error(`内置应用 ${key} 登记失败`);
  }

  const existing = new Set(app.tables.map((t) => t.key));
  const missing = template.tables.map((t, i) => ({ t, i })).filter(({ t }) => !existing.has(t.key));
  for (const { t, i } of missing) {
    try {
      await client.baseTable.create({ data: { appId: app.id, ...tableData(t, i) } });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
  }
  if (app.templateVersion < template.version) {
    await client.baseApp.updateMany({ where: { id: app.id, templateVersion: { lt: template.version } }, data: { templateVersion: template.version } });
  }
  if (!missing.length && app.templateVersion >= template.version) return app;
  const fresh = await loadApp(client, key);
  if (!fresh) throw new Error(`内置应用 ${key} 登记失败`);
  return fresh;
}

/** 按表引用（"<appKey>.<tableKey>"）查找 Base 表及其所属应用 */
export async function findBaseTable(client: DbClient, tableRef: string): Promise<BaseTableWithApp | null> {
  const parsed = parseBaseTableRef(tableRef);
  if (!parsed) return null;
  return client.baseTable.findFirst({ where: { key: parsed.tableKey, app: { key: parsed.appKey } }, include: { app: true } });
}
