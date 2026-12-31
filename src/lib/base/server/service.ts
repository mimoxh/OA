/**
 * Base 服务端业务层：路由与测试的唯一入口。负责应用 / 表解析（内置应用自动登记、
 * PMS 首次访问时触发遗留个人待办迁移）、表结构保存（乐观锁 + 系统字段校验）、
 * 行读写（走行源，写后按受众实时推送）、视图保存与关联目标查询。不依赖 next/*。
 */
import "./sources/entity";
import { getDisabledApps } from "@/lib/apps-store";
import { BASE_CUSTOM_FIELD_TYPES, isBaseKey, type FieldDefinition, type RowDTO, type RowInput, type RowPage, type RowPatch, type RowPosition, type RowWriteDTO, type TablePayload, type ViewQuery } from "@/lib/base/core/types";
import { isBuiltinAppKey } from "@/lib/base/core/builtin-apps";
import { DATABASE_LIMITS } from "@/lib/docs/database/types";
import { migrateLegacyPersonalTodoProjects } from "@/lib/pms/personal";
import { hasPermission } from "@/lib/permissions";
import { getTableTemplate, isSystemFieldId } from "../templates";
import { ensureBuiltinApp, findBaseTable } from "./apps";
import { publishBaseChanged } from "./events";
import { BaseError, resolveRowSource, type BaseContext, type RowSource } from "./source";
import { mergeFields, parseStoredFields, type EntityRowSource } from "./sources/entity";
import { loadViewPrefs, removeView, resetViewPrefs, saveView, saveViewPrefs, type SaveViewInput } from "./views";
import type { ViewPrefs } from "@/lib/base/core/view-prefs";
import { withPmsDenialAudit } from "@/lib/pms/service";
import { runSqliteImmediateTx } from "@/lib/orca/v3/tx";
import { maybeAutoTriggerOrcaForTask } from "@/lib/orca/task-loop";
import { runTaskCreateWithOrcaTakeover, runTaskWriteWithOrcaTakeover, type OrcaTakeoverOutcome } from "@/lib/orca/task-takeover";

export interface ResolvedTable {
  tableRef: string;
  table: NonNullable<Awaited<ReturnType<typeof findBaseTable>>>;
  source: RowSource;
}

// ── 遗留个人待办迁移：每进程最多并发一次，失败重置以便下次重试 ──
let migrationPromise: Promise<unknown> | null = null;

function triggerLegacyMigration(ctx: BaseContext) {
  if (!migrationPromise) {
    migrationPromise = migrateLegacyPersonalTodoProjects(ctx.client as never).catch((err) => {
      migrationPromise = null;
      console.error("[base] legacy personal todo migration failed", err);
    });
  }
  return migrationPromise;
}

/** 解析 appKey/tableKey：内置应用自动登记；应用停用或表不存在按 404 */
export async function resolveTable(ctx: BaseContext, appKey: string, tableKey: string): Promise<ResolvedTable> {
  if (!isBaseKey(appKey) || !isBaseKey(tableKey)) throw new BaseError(404, "表不存在");
  if (isBuiltinAppKey(appKey)) {
    await ensureBuiltinApp(ctx.client, appKey);
    if (appKey === "pms") await triggerLegacyMigration(ctx);
  }
  const tableRef = `${appKey}.${tableKey}`;
  const table = await findBaseTable(ctx.client, tableRef);
  if (!table || !table.app.enabled) throw new BaseError(404, "表不存在");
  if ((await getDisabledApps(ctx.client)).has(table.app.moduleKey as never)) throw new BaseError(404, "表不存在");
  const source = await resolveRowSource(ctx.client, { tableKind: "base", tableRef });
  if (!source) throw new BaseError(404, "表不存在");
  return { tableRef, table, source };
}

/** 表结构接口的响应：表结构 + 视图 + 成员，另带当前用户 id（前端据此识别自己的个人视图、本地解析 @me） */
export type BaseTablePayload = TablePayload & { currentUserId: string; viewPrefs: ViewPrefs };

export async function loadTablePayload(ctx: BaseContext, appKey: string, tableKey: string): Promise<BaseTablePayload> {
  const { tableRef, source } = await resolveTable(ctx, appKey, tableKey);
  const payload = await source.loadTable(ctx, tableRef);
  if (!payload) throw new BaseError(404, "表不存在");
  const viewPrefs = await loadViewPrefs(ctx, { tableKind: "base", tableRef }, payload.views);
  return { ...payload, currentUserId: ctx.user.id, viewPrefs };
}

// ── 表结构保存 ──

const CUSTOM_FIELD_TYPES = new Set<string>(BASE_CUSTOM_FIELD_TYPES);
const CUSTOM_ID = /^[A-Za-z0-9_-]{1,40}$/;

async function publishTableStructureChanged(ctx: BaseContext, tableRef: string) {
  try {
    const users = await ctx.client.user.findMany({ where: { active: true, isBot: false }, select: { id: true } });
    await publishBaseChanged(users.map((u) => u.id), { tableKind: "base", tableRef, rowIds: [] });
  } catch {
    /* 推送失败不影响请求 */
  }
}

/**
 * 保存表结构（自定义列 + 系统字段改名覆盖）：需要 pms:manage；乐观锁版本冲突 409。
 * 自定义列带 deletedAt 表示移入「已删除字段」（软删除，值保留），deletedAt 为空表示恢复；请求里缺席的旧自定义列同样软删除。
 */
export async function saveFields(ctx: BaseContext, appKey: string, tableKey: string, body: { revision?: unknown; fields?: unknown }): Promise<BaseTablePayload> {
  const { tableRef, table } = await resolveTable(ctx, appKey, tableKey);
  const template = getTableTemplate(tableRef);
  if (!template) throw new BaseError(404, "表不存在");
  if (!hasPermission(ctx.user.permissions, "pms:manage")) throw new BaseError(403, "需要表管理权限");
  if (typeof body.revision !== "number" || body.revision !== table.revision) throw new BaseError(409, "表结构已被他人修改，请刷新后重试", "REVISION_CONFLICT");
  if (!Array.isArray(body.fields)) throw new BaseError(422, "字段列表不合法");

  const templateById = new Map(template.fields.map((f) => [f.id, f]));
  const hasExtStorage = table.entityKey === "pms.task";
  const stored = parseStoredFields(table.fields);
  const mergedBefore = mergeFields(template.fields, stored);
  const existingCustom = new Map(mergedBefore.filter((f) => !isSystemFieldId(f.id)).map((f) => [f.id, f]));

  const seen = new Set<string>();
  const keptCustom = new Map<string, FieldDefinition>();
  const out: Array<FieldDefinition | { id: string; name: string }> = [];
  let customCount = 0;

  for (const raw of body.fields as Array<Partial<FieldDefinition> & { id?: unknown }>) {
    if (!raw || typeof raw.id !== "string") throw new BaseError(422, "字段缺少 id");
    const id = raw.id;
    if (seen.has(id)) throw new BaseError(422, `字段 ${id} 重复`);
    seen.add(id);

    if (isSystemFieldId(id)) {
      const tpl = templateById.get(id);
      if (!tpl) throw new BaseError(422, `系统字段 ${id} 不存在`);
      if (raw.deletedAt) throw new BaseError(422, "系统字段不能删除");
      if (raw.type !== undefined && raw.type !== tpl.type) throw new BaseError(422, `系统字段「${tpl.name}」的类型不能修改`);
      const name = typeof raw.name === "string" ? raw.name.trim() : tpl.name;
      if (tpl.system?.lock === "full" && name !== tpl.name) throw new BaseError(422, `系统字段「${tpl.name}」不能修改`);
      if (tpl.system?.lock === "schema" && name !== tpl.name) {
        if (!name || name.length > 100) throw new BaseError(422, "字段名称长度需在 1-100 字之间");
        out.push({ id, name });
      }
      continue;
    }

    // 自定义列
    if (!hasExtStorage) throw new BaseError(422, "该表暂不支持自定义列");
    if (!CUSTOM_ID.test(id)) throw new BaseError(422, "字段 id 只能包含字母数字与 - _，且不超过 40 字");
    const existing = existingCustom.get(id);
    const type = raw.type ?? existing?.type;
    if (typeof type !== "string" || !CUSTOM_FIELD_TYPES.has(type)) throw new BaseError(422, "暂不支持该字段类型");
    if (existing && type !== existing.type) throw new BaseError(422, "字段类型不能修改");
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name || name.length > DATABASE_LIMITS.name) throw new BaseError(422, `字段名称长度需在 1-${DATABASE_LIMITS.name} 字之间`);
    const field: FieldDefinition = { ...(existing ?? {}), ...(raw as FieldDefinition), id, name, type: type as FieldDefinition["type"] };
    if ((type === "select" || type === "multi_select") && Array.isArray(field.options)) {
      if (field.options.length > DATABASE_LIMITS.options) throw new BaseError(422, `选项不能超过 ${DATABASE_LIMITS.options} 个`);
      if (new Set(field.options.map((o) => o.id)).size !== field.options.length) throw new BaseError(422, "选项 id 重复");
    }
    // 软删除沿用已有的删除时间；deletedAt 为空（null / 缺省）即恢复
    if (typeof raw.deletedAt === "string" && raw.deletedAt) field.deletedAt = existing?.deletedAt || raw.deletedAt;
    else delete field.deletedAt;
    customCount += 1;
    if (customCount > DATABASE_LIMITS.properties) throw new BaseError(422, `自定义列不能超过 ${DATABASE_LIMITS.properties} 个`);
    keptCustom.set(id, field);
    out.push(field);
  }

  // 缺席的旧自定义列：软删除保留，避免 id 复用时旧值复活
  for (const [id, existing] of existingCustom) {
    if (!keptCustom.has(id) && !existing.deletedAt) {
      out.push({ ...existing, deletedAt: new Date().toISOString() });
    } else if (!keptCustom.has(id) && existing.deletedAt) {
      out.push(existing);
    }
  }

  const update = await ctx.client.baseTable.updateMany({
    where: { id: table.id, revision: table.revision },
    data: { fields: JSON.stringify(out), revision: { increment: 1 } },
  });
  if (!update.count) throw new BaseError(409, "表结构已被他人修改，请刷新后重试", "REVISION_CONFLICT");
  await publishTableStructureChanged(ctx, tableRef);
  return loadTablePayload(ctx, appKey, tableKey);
}


// ── 行查询与写入 ──

function sanitizeAggregates(raw: unknown): Record<string, never> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, never> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") (out as Record<string, string>)[k] = v;
  }
  return Object.keys(out).length ? (out as never) : undefined;
}

export async function queryRows(ctx: BaseContext, appKey: string, tableKey: string, body: Partial<ViewQuery> & { aggregates?: unknown }): Promise<RowPage & { aggregates?: Record<string, number | string | null> }> {
  const { tableRef, source } = await resolveTable(ctx, appKey, tableKey);
  const q: ViewQuery & { aggregates?: Record<string, never> } = {
    viewId: typeof body.viewId === "string" ? body.viewId : undefined,
    filters: Array.isArray(body.filters) ? (body.filters as never) : undefined,
    sorts: Array.isArray(body.sorts) ? (body.sorts as never) : undefined,
    search: typeof body.search === "string" ? body.search : undefined,
    cursor: typeof body.cursor === "string" ? body.cursor : undefined,
    limit: typeof body.limit === "number" ? body.limit : undefined,
    groupPropertyId: typeof body.groupPropertyId === "string" ? body.groupPropertyId : undefined,
    groupKey: body.groupKey === null || typeof body.groupKey === "string" ? (body.groupKey as string | null) : undefined,
    scope: sanitizeScope(body.scope),
    aggregates: sanitizeAggregates(body.aggregates),
  };
  const sourceWithAggregates = source as RowSource & Partial<EntityRowSource>;
  if (sourceWithAggregates.queryWithAggregates) return sourceWithAggregates.queryWithAggregates(ctx, tableRef, q as never);
  return source.query(ctx, tableRef, q);
}

/** 在事务中执行写操作（pms 服务要求事务客户端），提交后再推送 */
async function inTransaction<T>(ctx: BaseContext, fn: (tx: BaseContext) => Promise<T>): Promise<T> {
  const client = ctx.client as unknown as { $transaction?: <R>(fn: (tx: never) => Promise<R>) => Promise<R> };
  if (typeof client.$transaction === "function") {
    return client.$transaction((tx) => fn({ ...ctx, client: tx as never }));
  }
  return fn(ctx);
}

async function audienceOf(ctx: BaseContext, tableRef: string, source: RowSource, rowIds: string[]): Promise<string[]> {
  // 任务表：参与者（删除前 / 移动前后由适配器内部保证）；其余表推给操作者
  if (tableRef === "pms.task" && rowIds.length) {
    try {
      const { taskAudienceIds } = await import("@/lib/pms/task-access");
      const set = new Set<string>([ctx.user.id]);
      for (const id of rowIds) for (const uid of await taskAudienceIds(ctx.client, id)) set.add(uid);
      return [...set];
    } catch {
      return [ctx.user.id];
    }
  }
  return [ctx.user.id];
}

async function publishRows(tableRef: string, userIds: string[], rowIds: string[]) {
  try {
    await publishBaseChanged(userIds, { tableKind: "base", tableRef, rowIds });
  } catch {
    /* 推送失败不影响请求 */
  }
}

/** 请求里的 scope：只保留字符串值 */
export function sanitizeScope(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && v) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

/**
 * 表的固定范围（如项目页里的任务表 { projectId }）作为新行的默认值：键与系统字段的 system.key 同名时，
 * 关联字段写进 relations、其余写进 properties；请求里显式给出的值优先，和系统字段无关的键（如 standalone）忽略。
 */
function applyScopeDefaults(tableRef: string, input: RowInput, scope: Record<string, string> | undefined): RowInput {
  if (!scope) return input;
  const fields = getTableTemplate(tableRef)?.fields ?? [];
  const properties = { ...input.properties };
  const relations = { ...input.relations };
  for (const [key, value] of Object.entries(scope)) {
    const field = fields.find((f) => f.system?.key === key);
    if (field?.type === "relation" && relations[field.id] === undefined) relations[field.id] = [value];
    else if (field && field.type !== "relation" && properties[field.id] === undefined) properties[field.id] = value;
  }
  return { ...input, properties, relations };
}

/** 接手结果 → 行写入响应：只带提示所需字段，没有接手时原样返回行 */
function withTakeover(row: RowDTO, outcomes: readonly OrcaTakeoverOutcome[]): RowWriteDTO {
  if (!outcomes.length) return row;
  return { ...row, orcaTakeover: outcomes.map(({ status, reason, hint, hostOffline, mode, queued, targetBotName }) => ({ status, reason, hint, hostOffline, mode, queued, targetBotName })) };
}

export async function createRow(ctx: BaseContext, appKey: string, tableKey: string, input: RowInput, scope?: Record<string, string>): Promise<RowWriteDTO> {
  const { tableRef, source } = await resolveTable(ctx, appKey, tableKey);
  const data = applyScopeDefaults(tableRef, input, scope);
  const write = () => inTransaction(ctx, (tx) => source.create(tx, tableRef, data));
  // pms.task 行：根连接可走原子创建 + 接管；已经处于调用方事务时保留原作用域接管（无法再开外层原子事务）
  const canOuterTx = typeof (ctx.client as unknown as { $transaction?: unknown }).$transaction === "function";
  let row: RowDTO;
  let takeover: OrcaTakeoverOutcome[] = [];
  if (tableRef !== "pms.task") row = await withPmsDenialAudit(ctx.user, write);
  else if (canOuterTx) ({ value: row, takeover } = await runTaskCreateWithOrcaTakeover(ctx.client as never, ctx.user as never, (tx) => source.create({ ...ctx, client: tx as never }, tableRef, data)));
  else ({ value: row, orcaTakeover: takeover } = await runTaskWriteWithOrcaTakeover(ctx.client as never, ctx.user as never, write));
  await publishRows(tableRef, await audienceOf(ctx, tableRef, source, [row.id]), [row.id]);
  return withTakeover(row, takeover);
}

/** 按 id 批量取行（单行刷新、交付物提交后回读）：只返回当前用户可见的行，顺序与 rowIds 一致 */
export async function getRows(ctx: BaseContext, appKey: string, tableKey: string, rowIds: string[]): Promise<RowDTO[]> {
  const { tableRef, source } = await resolveTable(ctx, appKey, tableKey);
  if (rowIds.length > DATABASE_LIMITS.bulk) throw new BaseError(422, `单次最多读取 ${DATABASE_LIMITS.bulk} 行`);
  return source.getRows(ctx, tableRef, rowIds);
}

function assertPosition(tableRef: string, position: unknown): void {
  if (tableRef !== "pms.task") throw new BaseError(422, "该表不支持手动排序");
  const p = position as Partial<RowPosition> | null;
  if (typeof p?.anchorId !== "string" || !p.anchorId || (p.place !== "before" && p.place !== "after")) throw new BaseError(422, "排序位置不合法");
}

export async function updateRow(ctx: BaseContext, appKey: string, tableKey: string, rowId: string, patch: RowPatch): Promise<RowWriteDTO> {
  const { tableRef, source } = await resolveTable(ctx, appKey, tableKey);
  if (patch.position !== undefined) assertPosition(tableRef, patch.position);
  const reorderedFor: string[] = [];
  const before = tableRef === "pms.task" ? await audienceOf(ctx, tableRef, source, [rowId]) : [ctx.user.id];
  // 带位置的写入从事务开始就占写锁：读相邻任务到写入之间不会夹进别人的移动
  const write = () =>
    patch.position
      ? runSqliteImmediateTx(ctx.client, (tx) => source.update({ ...ctx, client: tx, onReordered: (ids) => void reorderedFor.push(...ids) }, tableRef, rowId, patch))
      : inTransaction(ctx, (tx) => source.update(tx, tableRef, rowId, patch));
  const { value: row, orcaTakeover } = tableRef === "pms.task"
    ? await runTaskWriteWithOrcaTakeover(ctx.client as never, ctx.user as never, write)
    : { value: await withPmsDenialAudit(ctx.user, write), orcaTakeover: [] };
  // 与任务抽屉改状态（pms/actions.ts 的 updateTask）一致：改为待办时按仓库策略 ON_TODO 自动触发，触发失败不影响本次修改
  if (tableRef === "pms.task" && patch.properties?.sys_status === "TODO") {
    await maybeAutoTriggerOrcaForTask(ctx.client as never, ctx.user as never, rowId).catch(() => {});
  }
  const after = await audienceOf(ctx, tableRef, source, [rowId]);
  // 重编号后其他行的顺序值也变了：推送空 rowIds，让客户端整表刷新
  await publishRows(tableRef, [...new Set([...before, ...after, ...reorderedFor])], reorderedFor.length ? [] : [rowId]);
  return withTakeover(row, orcaTakeover);
}

export async function removeRows(ctx: BaseContext, appKey: string, tableKey: string, rowIds: string[]): Promise<{ deleted: string[] }> {
  const { tableRef, source } = await resolveTable(ctx, appKey, tableKey);
  if (!Array.isArray(rowIds)) throw new BaseError(422, "rowIds 必须是数组");
  const before = await audienceOf(ctx, tableRef, source, rowIds);
  const deleted = await inTransaction(ctx, (tx) => source.remove(tx, tableRef, rowIds));
  await publishRows(tableRef, before, deleted);
  return { deleted };
}

// ── 视图 ──

async function tableWithManage(ctx: BaseContext, appKey: string, tableKey: string) {
  const { tableRef } = await resolveTable(ctx, appKey, tableKey);
  const payload = await loadTablePayload(ctx, appKey, tableKey);
  return { tableRef, canManage: payload.table.canManage };
}

export async function saveViewFor(ctx: BaseContext, appKey: string, tableKey: string, input: SaveViewInput, opts: { create: boolean; id?: string }) {
  const { tableRef, canManage } = await tableWithManage(ctx, appKey, tableKey);
  return saveView(ctx, { tableKind: "base", tableRef, canManage }, input, opts);
}

export async function removeViewFor(ctx: BaseContext, appKey: string, tableKey: string, viewId: string) {
  const { tableRef, canManage } = await tableWithManage(ctx, appKey, tableKey);
  await removeView(ctx, { tableKind: "base", tableRef, canManage }, viewId);
  return { ok: true as const };
}

async function tableForPrefs(ctx: BaseContext, appKey: string, tableKey: string) {
  const { tableRef, source } = await resolveTable(ctx, appKey, tableKey);
  const payload = await source.loadTable(ctx, tableRef);
  if (!payload) throw new BaseError(404, "表不存在");
  return { tableRef: { tableKind: "base" as const, tableRef }, views: payload.views };
}

export async function saveViewPrefsFor(ctx: BaseContext, appKey: string, tableKey: string, body: unknown) {
  const target = await tableForPrefs(ctx, appKey, tableKey);
  const viewPrefs = await saveViewPrefs(ctx, target.tableRef, target.views, body);
  return { viewPrefs };
}

export async function resetViewPrefsFor(ctx: BaseContext, appKey: string, tableKey: string) {
  const target = await tableForPrefs(ctx, appKey, tableKey);
  const viewPrefs = await resetViewPrefs(ctx, target.tableRef);
  return { viewPrefs };
}

// ── 关联目标 ──

export async function relationTargets(ctx: BaseContext, appKey: string, tableKey: string, fieldId: string, q: string, scope: Record<string, string>) {
  const { tableRef } = await resolveTable(ctx, appKey, tableKey);
  const template = getTableTemplate(tableRef);
  const field = template?.fields.find((f) => f.id === fieldId);
  if (!field || field.type !== "relation") throw new BaseError(422, "该字段不是关联字段");
  // 实体行源的关联目标查询挂在适配器上：通过 kind 找到实现
  const mod = await import("./sources/entity");
  const items = await mod.relationTargetsFor(ctx, tableRef, fieldId, q ?? "", scope ?? {});
  return { items };
}
