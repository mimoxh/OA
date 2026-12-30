/**
 * 多维表格引擎（Base）的核心契约：字段、视图、行、表与应用模板的类型定义。
 * 只含类型与常量，客户端与服务端共用，不依赖 next/* 与数据库。
 * 云文档多维表格的 PropertyDefinition / DatabaseView / DatabaseRow 可以直接赋值给这里的
 * FieldDefinition / ViewDefinition / RowDTO。
 */
import {
  DATABASE_VIEW_TYPES,
  PROPERTY_TYPES,
  PROPERTY_TYPE_LABEL,
  type DatabaseRow,
  type DatabaseView,
  type PersonOption,
  type PropertyDefinition,
  type PropertyType,
  type PropertyValue,
  type RelationConfig,
  type ViewFilterEntry,
  type ViewSort,
} from "@/lib/docs/database/types";
import type { TakeoverOutcomeLike } from "@/lib/orca/task-takeover-shared";

// ── 表引用 ──

export const TABLE_KINDS = ["doc", "base"] as const;
/** doc：云文档多维表格（Document.kind = "database"）；base：BaseApp 下登记的 BaseTable */
export type TableKind = (typeof TABLE_KINDS)[number];

/**
 * 一张表的全局引用。tableRef 的含义随 tableKind 而定：
 * doc 时是多维表格文档 id；base 时是 "<BaseApp.key>.<BaseTable.key>"，例如 "pms.task"（见 baseTableRef）。
 */
export interface TableRef {
  tableKind: TableKind;
  tableRef: string;
}

export interface RowRef extends TableRef {
  rowId: string;
}

const BASE_KEY = /^[a-z][a-z0-9_]*$/;

export function isBaseKey(key: string): boolean {
  return BASE_KEY.test(key);
}

export function baseTableRef(appKey: string, tableKey: string): string {
  return `${appKey}.${tableKey}`;
}

export function parseBaseTableRef(tableRef: string): { appKey: string; tableKey: string } | null {
  const [appKey, tableKey, ...rest] = tableRef.split(".");
  if (rest.length || !appKey || !tableKey || !isBaseKey(appKey) || !isBaseKey(tableKey)) return null;
  return { appKey, tableKey };
}

// ── 字段 ──

export const BASE_EXTRA_FIELD_TYPES = ["lookup", "autonumber", "deliverable", "created_by", "im_source"] as const;
export type BaseExtraFieldType = (typeof BASE_EXTRA_FIELD_TYPES)[number];

export const FIELD_TYPES = [...PROPERTY_TYPES, ...BASE_EXTRA_FIELD_TYPES] as const;
export type FieldType = PropertyType | BaseExtraFieldType;

export const FIELD_TYPE_LABEL: Record<FieldType, string> = {
  ...PROPERTY_TYPE_LABEL,
  lookup: "查找引用",
  autonumber: "自动编号",
  deliverable: "交付物",
  created_by: "创建人",
  im_source: "消息来源",
};

export function isDocPropertyType(type: FieldType): type is PropertyType {
  return (PROPERTY_TYPES as readonly string[]).includes(type);
}

/** 值由系统生成、用户不能直接填写的字段类型 */
export const READONLY_FIELD_TYPES: readonly FieldType[] = [
  "created_time",
  "updated_time",
  "formula",
  "rollup",
  "lookup",
  "autonumber",
  "created_by",
  "im_source",
];

export function isReadonlyFieldType(type: FieldType): boolean {
  return READONLY_FIELD_TYPES.includes(type);
}

/** Base 实体表里用户可以新增的扩展列类型（值存放在实体的 ext 里；服务端按它校验，前端按它提供可选类型） */
export const BASE_CUSTOM_FIELD_TYPES = [
  "text",
  "number",
  "select",
  "multi_select",
  "date",
  "checkbox",
  "url",
  "person",
  "deliverable",
] as const satisfies readonly FieldType[];

export interface FieldRelationConfig extends RelationConfig {
  /** 关联数量上限，缺省为 many */
  limit?: "one" | "many";
  /** 目标表所在的引擎，缺省为 doc；base 时 databaseId 存的是 Base 表引用（如 "pms.project"） */
  tableKind?: TableKind;
}

export interface PersonFieldConfig {
  multiple?: boolean;
  /** 可选人员范围：space 为表所在空间 / 项目的成员，org 为全体在职成员 */
  scope?: "space" | "org";
}

export interface LookupFieldConfig {
  relationPropertyId: string;
  targetPropertyId: string;
}

export interface AutonumberFieldConfig {
  prefix?: string;
  /** 序号补零到的位数 */
  width?: number;
  /** 按关联行分段编号：前缀取关联行的 prefixField 值，没有关联行时用 emptyPrefix */
  scope?: { relationPropertyId: string; prefixField: string; emptyPrefix: string };
}

export interface DeliverableFieldConfig {
  /** 允许上传的扩展名（不带点），缺省不限制 */
  accept?: string[];
}

export interface SystemFieldConfig {
  /** 系统字段在实体上的键，如 "status"、"assigneeId" */
  key: string;
  /** full：不能改名、改配置、删除；schema：不能删除和改类型，但可以改名、隐藏 */
  lock: "full" | "schema";
}

export interface FieldDefinition extends Omit<PropertyDefinition, "type" | "relation"> {
  type: FieldType;
  relation?: FieldRelationConfig;
  person?: PersonFieldConfig;
  lookup?: LookupFieldConfig;
  autonumber?: AutonumberFieldConfig;
  deliverable?: DeliverableFieldConfig;
  system?: SystemFieldConfig;
}

// ── 行 ──

/** 交付物字段在一行上的最新版本摘要（历史版本按需另取） */
export interface DeliverableSummary {
  latestVersionId: string;
  version: number;
  /** 展示用版本号，如 "V3" */
  versionLabel: string;
  fileName: string;
  ext: string;
  family: string;
  mediaType: string;
  size: number;
  note: string | null;
  createdById: string;
  createdAt: string;
  totalVersions: number;
}

/** 行的来源消息（消息转任务等） */
export interface ImSourceSummary {
  conversationId: string;
  messageId: string | null;
  /** 来源会话的成员是否可以看到这一行 */
  visible: boolean;
}

/** 任务的显式附件与关联资料计数摘要（pms.task 系统列 sys_attachments） */
export interface TaskAttachmentSummary {
  images: number;
  files: number;
  docs: number;
  total: number;
}

export interface RowPerms {
  canEdit: boolean;
  canDelete: boolean;
}

export interface RowDTO extends DatabaseRow {
  /** 自动编号的展示值，如 "PRJ-001-12" */
  code?: string | null;
  /** 交付物字段 id → 最新版本摘要 */
  deliverables?: Record<string, DeliverableSummary | null>;
  /** 显式附件与关联资料摘要（仅 pms.task 填充） */
  attachments?: TaskAttachmentSummary | null;
  imSource?: ImSourceSummary | null;
  /** 行级权限；缺省时按表级 canWrite 处理 */
  perms?: RowPerms;
}

export interface RowInput {
  title?: string;
  icon?: string | null;
  properties?: Record<string, PropertyValue | null>;
  /** 关联字段 id → 目标行 id 列表 */
  relations?: Record<string, string[]>;
}

export const CROSS_PROJECT_ORDER_MESSAGE = "暂不支持跨项目调整顺序，请按项目筛选后或同项目内拖拽";

/** 手动顺序里的落点：排到 anchorId 这一行的紧前 / 紧后（被筛掉的行也算在内） */
export interface RowPosition {
  anchorId: string;
  place: "before" | "after";
}

export interface RowPatch extends RowInput {
  cover?: string | null;
  /** 调整手动顺序，与同一次的字段改动一起成功或失败；目前只有任务表支持 */
  position?: RowPosition;
}

// ── 视图 ──

export const VIEW_TYPES = [...DATABASE_VIEW_TYPES, "gantt"] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

export const VIEW_SCOPES = ["shared", "personal"] as const;
export type ViewScope = (typeof VIEW_SCOPES)[number];

export interface ViewDefinition extends Omit<DatabaseView, "type"> {
  type: ViewType;
  /** 甘特视图的结束日期字段（开始日期用 datePropertyId） */
  endDatePropertyId?: string;
  /** 缺省为 shared（云文档多维表格的视图都是共享视图） */
  scope?: ViewScope;
  /** 个人视图的所有者 */
  ownerId?: string | null;
  sortOrder?: number;
  /** 应用模板的预置视图（id 为 preset_<key>）：只读，不能改名、删除或覆盖保存，可另存为个人视图 */
  preset?: boolean;
}

/** BaseView.config 中保存的部分：视图定义去掉独立成列的字段 */
export type ViewConfig = Omit<ViewDefinition, "id" | "name" | "type" | "scope" | "ownerId" | "sortOrder" | "preset">;

export const BASE_PAGE_SIZE = { default: 100, max: 500 } as const;

export interface ViewQuery {
  /** 以某个已保存视图的筛选、排序为基础；缺省时用表的默认顺序 */
  viewId?: string;
  /** 额外筛选，与视图自带的筛选同时生效 */
  filters?: ViewFilterEntry[];
  /** 覆盖视图排序 */
  sorts?: ViewSort[];
  /** 在标题与文本类字段中搜索的关键字 */
  search?: string;
  /** 行源自定义的上下文范围，例如项目页内的任务表传 { projectId } */
  scope?: Record<string, string>;
  /** 按该字段分组返回；再传 groupKey 时只取这一组的下一页 */
  groupPropertyId?: string;
  groupKey?: string | null;
  cursor?: string | null;
  limit?: number;
}

export interface GroupPage {
  /** 分组值；null 为「未分组」 */
  key: string | null;
  label: string;
  total: number;
  rows: RowDTO[];
  nextCursor: string | null;
}

export interface RowPage {
  rows: RowDTO[];
  /** 符合筛选条件的总行数（已按可见性过滤） */
  total: number;
  nextCursor: string | null;
  /** 分组查询时返回，此时 rows 为空 */
  groups?: GroupPage[];
}

// ── 行级权限 ──

export const ROW_ACL_ACTIONS = ["view", "edit", "delete"] as const;
export type RowAclAction = (typeof ROW_ACL_ACTIONS)[number];

export type RowAclSubject =
  /** 行的创建人 */
  | { kind: "creator" }
  /** 某个人员字段中的人，如负责人、协作人 */
  | { kind: "field"; fieldId: string }
  /** 行的来源会话成员（仅当该行允许来源会话可见） */
  | { kind: "im_source" }
  /** 拥有某个权限点的人，如 "pms:manage" */
  | { kind: "permission"; permission: string }
  | { kind: "everyone" };

export interface RowAclRule {
  subject: RowAclSubject;
  actions: RowAclAction[];
}

/** BaseTable.rowAcl：缺省（{}）为 open，即只按表级权限控制；restricted 时一行只对命中规则的人开放 */
export interface RowAclPolicy {
  mode?: "open" | "restricted";
  rules?: RowAclRule[];
}

// ── 表 ──

export const TABLE_SOURCES = ["doc", "entity", "native"] as const;
/** doc：云文档多维表格；entity：映射到业务实体表（如 Task）；native：行数据存放在 Base 自己的行表里 */
export type TableSource = (typeof TABLE_SOURCES)[number];

export interface TableMeta extends TableRef {
  name: string;
  icon: string | null;
  source: TableSource;
  /** entity 表映射的业务实体，如 "pms.task" */
  entityKey: string | null;
  /** 所属 BaseApp.key；云文档多维表格为 null */
  appKey: string | null;
  fields: FieldDefinition[];
  revision: number;
  rowAcl: RowAclPolicy;
  /** 可以新增、修改、删除行（行级权限另见 RowDTO.perms） */
  canWrite: boolean;
  /** 可以修改表结构与共享视图 */
  canManage: boolean;
}

export interface TablePayload {
  table: TableMeta;
  views: ViewDefinition[];
  /** 人员字段可选的成员 */
  members: PersonOption[];
  /** 首屏数据；只取表结构时不返回 */
  page?: RowPage;
}

/** 写入一行的结果：任务行新增 Orca Bot 负责人 / 协作人时带上自动接手结果（只含提示所需字段，不含 Bot id） */
export type RowWriteDTO = RowDTO & { orcaTakeover?: TakeoverOutcomeLike[] };

/** 前端访问一张表的统一入口（HTTP 实现与测试替身都实现它） */
export interface TableClient {
  readonly table: TableRef;
  load(query?: ViewQuery): Promise<TablePayload>;
  query(query: ViewQuery): Promise<RowPage>;
  getRows(rowIds: string[]): Promise<RowDTO[]>;
  createRow(input: RowInput): Promise<RowWriteDTO>;
  updateRow(rowId: string, patch: RowPatch): Promise<RowWriteDTO>;
  /** 返回实际删除的行 id */
  removeRows(rowIds: string[]): Promise<string[]>;
  saveView(view: ViewDefinition): Promise<ViewDefinition>;
  removeView(viewId: string): Promise<void>;
}

// ── 应用模板 ──

export const BASE_APP_KINDS = ["builtin", "custom"] as const;
export type BaseAppKind = (typeof BASE_APP_KINDS)[number];

export interface BaseViewTemplate {
  key: string;
  name: string;
  type: ViewType;
  config?: Partial<ViewConfig>;
}

export interface BaseTableTemplate {
  /** 应用内唯一，与 BaseTable.key 对应 */
  key: string;
  name: string;
  icon?: string;
  source: Exclude<TableSource, "doc">;
  entityKey?: string;
  /**
   * native 表：建表时写入 BaseTable.fields 的初始字段。
   * entity 表：由行源在代码里声明的系统字段，不落库；BaseTable.fields 只保存用户添加的扩展列。
   */
  fields: FieldDefinition[];
  rowAcl?: RowAclPolicy;
  /** 首次创建时生成的共享视图 */
  views?: BaseViewTemplate[];
}

export interface BaseAppTemplate {
  /** 内置应用为固定 key（如 "pms"），自定义应用模板实例化后为 app_<id> */
  key: string;
  name: string;
  icon: string;
  color: string;
  description?: string;
  kind: BaseAppKind;
  /** 对应的权限模块（MODULES 中的 key），应用停用与权限判断沿用该模块 */
  moduleKey?: string;
  /** 模板版本；高于库内 BaseApp.templateVersion 时补建缺少的表 */
  version: number;
  tables: BaseTableTemplate[];
}
