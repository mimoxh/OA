/**
 * 权限点目录与兼容层（客户端 / 服务端 / 协同服务共用，不依赖 next/* 或数据库）。
 *
 * - 细粒度权限点按「应用 / 系统后台 / 个人工具」分组，`<module>:view` 为模块的查看（入口）权限，
 *   同模块下的其他动作权限隐含 `<module>:view`。
 * - `admin` 为超级管理员：拥有全部权限，只能由内置 admin 角色持有。
 * - 旧版 17 个权限点（`<module>:view` / `<module>:edit` / `admin`）通过 LEGACY_MAP 展开为细粒度权限点，
 *   `Role.permVersion = 1` 的存量角色无需重新配置即可按原语义工作。
 */
export const CORE_MODULES = [
  { key: "docs", name: "文档", description: "知识库与协同文档" },
  { key: "oa", name: "OA 办公", description: "审批、公告、日程" },
  { key: "crm", name: "CRM 客户", description: "客户、商机、跟进" },
  { key: "erp", name: "ERP 企业资源", description: "产品、采购、销售", defaultEnabled: false },
  { key: "finance", name: "财务", description: "应收应付、凭证", defaultEnabled: false },
  { key: "wms", name: "WMS 仓储", description: "仓库、库存、出入库", defaultEnabled: false },
  { key: "tms", name: "TMS 运输", description: "运输单、车辆、司机", defaultEnabled: false },
  { key: "pms", name: "PMS 项目", description: "项目、任务、里程碑" },
] as const;

export const PLUGIN_MODULES = [
  {
    key: "orca",
    name: "Orca 研发协同",
    description: "连接开发机 Orca 多机工作区，同步代码仓库、专职 Bot 团队与研发会话历史，支持一键同步为 OA 开发项目与跨端研发协同",
    defaultEnabled: false,
    plugin: true,
  },
] as const;

/** 常驻能力：没有启停开关，AppSetting 里的记录不起作用；能否使用只看权限点 */
export const ALWAYS_ON_MODULES = [{ key: "workflow", name: "工作流", description: "图形化编排 AI 流程，按版本发布与运行，支持接入 Skills 与 MCP" }] as const;

export const MODULES = [...CORE_MODULES, ...PLUGIN_MODULES, ...ALWAYS_ON_MODULES] as const;

export type CoreModuleKey = (typeof CORE_MODULES)[number]["key"];
export type PluginModuleKey = (typeof PLUGIN_MODULES)[number]["key"];
export type ModuleKey = (typeof MODULES)[number]["key"];

export function isPluginModule(key: string): key is PluginModuleKey {
  return PLUGIN_MODULES.some((m) => m.key === key);
}

export function isAlwaysOnModule(key: string): boolean {
  return ALWAYS_ON_MODULES.some((m) => m.key === key);
}

export function isDefaultEnabledModule(key: ModuleKey): boolean {
  const m = MODULES.find((x) => x.key === key);
  return !(m && "defaultEnabled" in m && m.defaultEnabled === false);
}

export type PermissionItem = {
  key: string;
  label: string;
  description: string;
  /** 高危动作（删除、作废、清空、管理配置），界面上标红提示 */
  danger?: boolean;
};

export type PermissionGroup = {
  key: string;
  label: string;
  description: string;
  /** 对应的工作台应用；系统后台与个人工具为 null */
  app: ModuleKey | null;
  items: readonly PermissionItem[];
};

export const PERMISSION_GROUPS = [
  {
    key: "docs",
    label: "云文档",
    description: "知识库空间、协同文档、数据库与白板",
    app: "docs",
    items: [
      { key: "docs:view", label: "查看文档", description: "访问云文档、阅读可见空间中的文档、评论" },
      { key: "docs:edit", label: "编辑文档", description: "在有编辑权的空间中新建、编辑、移动、删除到回收站" },
      { key: "docs:space_create", label: "新建空间", description: "创建新的公开 / 私有知识库空间" },
      { key: "docs:trash_empty", label: "清空回收站", description: "彻底删除自己有管理权的空间中的回收站文档", danger: true },
    ],
  },
  {
    key: "oa",
    label: "OA 办公",
    description: "审批、公告、日程会议",
    app: "oa",
    items: [
      { key: "oa:view", label: "个人审批与日程", description: "发起 / 处理自己的审批、查看公告、管理自己的日程" },
      { key: "oa:announcement", label: "公告管理", description: "发布、置顶、删除公告" },
      { key: "oa:flow", label: "审批流设计", description: "新建、修改、停用审批流程", danger: true },
      { key: "oa:approval_all", label: "全员审批查看", description: "查看公司全部审批单（不受数据范围限制）" },
    ],
  },
  {
    key: "crm",
    label: "CRM 客户",
    description: "客户、联系人、商机、跟进记录",
    app: "crm",
    items: [
      { key: "crm:view", label: "查看", description: "按数据范围查看客户、联系人、商机与跟进" },
      { key: "crm:write", label: "新建 / 编辑", description: "新建与编辑客户、联系人、商机，记录跟进" },
      { key: "crm:manage", label: "删除 / 管理", description: "删除客户、联系人、商机，删除他人的跟进记录", danger: true },
      { key: "crm:export", label: "导出", description: "把客户列表导出为 CSV（数据范围内、当前筛选的记录）", danger: true },
    ],
  },
  {
    key: "erp",
    label: "ERP 企业资源",
    description: "产品、供应商、采购与销售订单",
    app: "erp",
    items: [
      { key: "erp:view", label: "查看", description: "访问经营概览、产品与供应商资料，按数据范围查看订单" },
      { key: "erp:product", label: "产品管理", description: "新建、编辑、上下架产品" },
      { key: "erp:cost_view", label: "查看成本价", description: "查看产品成本价与采购单价" },
      { key: "erp:supplier", label: "供应商管理", description: "新建、编辑、删除供应商" },
      { key: "erp:purchase", label: "采购订单", description: "新建、提交、撤回、取消、删除采购订单" },
      { key: "erp:sales", label: "销售订单", description: "新建、确认、取消、删除销售订单，商机转订单" },
      { key: "erp:export", label: "导出", description: "把销售单列表导出为 CSV（数据范围内、当前筛选的记录）", danger: true },
    ],
  },
  {
    key: "finance",
    label: "财务",
    description: "应收应付、收付款、凭证与科目",
    app: "finance",
    items: [
      { key: "finance:view", label: "查看", description: "查看应收应付、收付款记录、凭证与科目余额" },
      { key: "finance:payment", label: "收付款", description: "登记发票收款 / 付款" },
      { key: "finance:voucher", label: "凭证与科目", description: "录入手工凭证、新建与重命名会计科目" },
      { key: "finance:void", label: "发票作废", description: "作废应收 / 应付发票", danger: true },
      { key: "finance:export", label: "导出", description: "把应收应付列表导出为 CSV", danger: true },
    ],
  },
  {
    key: "wms",
    label: "WMS 仓储",
    description: "仓库、库位、库存、出入库",
    app: "wms",
    items: [
      { key: "wms:view", label: "查看", description: "查看库存、出入库单与库存流水" },
      { key: "wms:write", label: "出入库作业", description: "新建与执行入库、出库、调拨（按数据范围限定可操作的仓库）" },
      { key: "wms:manage", label: "仓库管理 / 盘点", description: "维护仓库与库位、库存盘点调整", danger: true },
      { key: "wms:export", label: "导出", description: "把库存列表导出为 CSV，成本价与金额另需「查看成本价」", danger: true },
    ],
  },
  {
    key: "tms",
    label: "TMS 运输",
    description: "运输单、车辆、司机、线路",
    app: "tms",
    items: [
      { key: "tms:view", label: "查看", description: "按数据范围查看运输单；司机可执行自己运单的发车、上报与签收" },
      { key: "tms:write", label: "调度", description: "新建运输单、派车、取消运输单" },
      { key: "tms:manage", label: "车辆 / 司机 / 线路管理", description: "维护车辆、司机与线路档案", danger: true },
    ],
  },
  {
    key: "pms",
    label: "PMS 项目",
    description: "项目、任务、里程碑、工时",
    app: "pms",
    items: [
      { key: "pms:view", label: "查看", description: "按数据范围查看项目；项目成员可编辑所在项目的任务" },
      { key: "pms:write", label: "新建项目", description: "新建项目（创建者自动成为项目负责人）" },
      { key: "pms:manage", label: "项目管理", description: "管理可见范围内所有项目的属性、成员与删除", danger: true },
    ],
  },
  {
    key: "orca",
    label: "Orca 研发协同",
    description: "可选扩展插件：与专职 Bot 会话、分发 OA 任务、查看关联项目与 AI 用量",
    app: "orca",
    items: [
      {
        key: "orca:view",
        label: "查看项目研发信息",
        description: "插件启用后，可查看本人有权访问且已绑定 Orca 的开发项目「代码与 Orca」面板与已共享研发会话（不含私有 Bot 会话）",
      },
      {
        key: "orca:dispatch",
        label: "调用与派单",
        description: "在已绑定 Orca 的开发项目中将任务指派给项目专职 Bot、触发需求规划与多 Bot 专项会诊",
      },
      {
        key: "orca:admin",
        label: "Bot 会话与插件管理",
        description: "在设置页配置节点接入、与专职 Bot 会话并拍板事项、查看 AI 提供商用量、将项目与 OA 任务交给 Bot",
        danger: true,
      },
    ],
  },
  {
    key: "workflow",
    label: "工作流",
    description: "编排、发布与运行 AI 流程（除权限点外，还需是该流程的所有者或成员）",
    app: "workflow",
    items: [
      { key: "workflow:view", label: "查看", description: "查看本人有权访问的流程、版本与运行" },
      { key: "workflow:edit", label: "编辑流程", description: "新建流程、编辑草稿、试运行" },
      { key: "workflow:run", label: "运行流程", description: "手动运行已发布的流程，重跑失败的运行" },
      { key: "workflow:publish", label: "发布流程", description: "提交发布、回滚版本、启停触发" },
      {
        key: "workflow:manage",
        label: "工作流管理",
        description: "管理 Skill、MCP Server 与内网放行，停用任意流程、终止任意运行；默认看不到他人运行的输入输出",
        danger: true,
      },
    ],
  },
  {
    key: "webhook",
    label: "个人工具",
    description: "个人私有能力开关（机器人与密钥始终仅本人可见）",
    app: null,
    items: [
      {
        key: "webhook:use",
        label: "我的 Webhook 机器人",
        description: "在「设置 → 我的机器人」管理自己的 Webhook 机器人，并使用 Orca 模型目录按钮；机器人与密钥严格仅创建者本人可见",
      },
      {
        key: "ai:use",
        label: "内置 AI 助手",
        description: "使用可见的 AI Agent（Hermes / OpenAI 兼容），创建个人模型服务，并用本人的个人模型服务创建私有 Agent；个人配置与密钥严格仅本人可见",
      },
    ],
  },
  {
    key: "settings",
    label: "系统后台",
    description: "分级管理员的后台子模块",
    app: null,
    items: [
      { key: "settings:members", label: "成员管理", description: "新建、编辑、停用成员，重置密码，分配角色（不能管理超级管理员）" },
      { key: "settings:departments", label: "部门管理", description: "维护部门树与部门负责人" },
      { key: "settings:roles", label: "角色权限", description: "管理角色、权限、数据范围与角色成员（不能授予超出自身的权限）", danger: true },
      { key: "settings:apps", label: "应用管理", description: "全局启用 / 停用应用，设置公司名称，接收新版本通知并更新 OA（建议仅超级管理员或受控授权）", danger: true },
      { key: "settings:audit", label: "操作审计", description: "查看全站操作审计日志" },
      { key: "settings:orca_catalog", label: "Orca 模型目录管理", description: "管理 Orca 目录同步密钥、自定义模型与快照" },
      {
        key: "settings:ai",
        label: "AI 服务与共享 Agent 管理",
        description: "管理系统级 AI 模型服务（Hermes / OpenAI 兼容）与全员 / 指定角色可见的共享 Agent，仅此权限可用系统级模型服务创建 Agent；看不到他人的个人配置",
        danger: true,
      },
    ],
  },
] as const satisfies readonly PermissionGroup[];

type GroupItemKey<G> = G extends { items: readonly (infer I)[] } ? (I extends { key: infer K } ? K : never) : never;

export type FinePermission = GroupItemKey<(typeof PERMISSION_GROUPS)[number]>;
export type Permission = FinePermission | "admin";
export type LegacyPermission = `${CoreModuleKey}:view` | `${CoreModuleKey}:edit` | "admin";

export const FINE_PERMISSIONS: FinePermission[] = PERMISSION_GROUPS.flatMap((g) => g.items.map((i) => i.key as FinePermission));
export const ALL_PERMISSIONS: Permission[] = [...FINE_PERMISSIONS, "admin"];

/** 旧版 17 个权限点（仅 8 个核心模块 + admin） */
export const LEGACY_PERMISSIONS: LegacyPermission[] = [
  ...CORE_MODULES.flatMap((m) => [`${m.key}:view`, `${m.key}:edit`] as LegacyPermission[]),
  "admin",
];

const groupItems = (key: string) => (PERMISSION_GROUPS.find((g) => g.key === key)?.items ?? []).map((i) => i.key as FinePermission);

/**
 * 旧权限点 → 细粒度权限点的兼容映射：
 * `<m>:view` 保持原来的「只读」语义（ERP 旧版查看可见成本价），`<m>:edit` 展开为该模块全部动作，
 * 旧版所有成员都能使用个人 Webhook 机器人与内置 AI 助手，因此任何非空的旧角色都附带 `webhook:use` 与 `ai:use`。
 */
export const LEGACY_MAP: Record<LegacyPermission, Permission[]> = {
  ...(Object.fromEntries(
    CORE_MODULES.flatMap((m) => [
      [`${m.key}:view`, m.key === "erp" ? ["erp:view", "erp:cost_view"] : [`${m.key}:view`]],
      [`${m.key}:edit`, groupItems(m.key)],
    ]),
  ) as Record<Exclude<LegacyPermission, "admin">, Permission[]>),
  admin: ["admin"],
};

const FINE_SET = new Set<string>(ALL_PERMISSIONS);
const LEGACY_SET = new Set<string>(LEGACY_PERMISSIONS);
const MODULE_SET = new Set<string>(MODULES.map((m) => m.key));

export const PERMISSION_LABELS: Record<string, string> = Object.fromEntries([
  ...PERMISSION_GROUPS.flatMap((g) => g.items.map((i) => [i.key, `${g.label} · ${i.label}`])),
  ...CORE_MODULES.filter((m) => !FINE_SET.has(`${m.key}:edit`)).map((m) => [`${m.key}:edit`, `${m.name} · 编辑（旧版，含全部动作）`]),
  ["admin", "超级管理员（全部权限）"],
]);

export function isPermission(p: unknown): p is Permission {
  return typeof p === "string" && FINE_SET.has(p);
}

/** 权限点所属的应用模块（`<module>:<action>`），系统后台与个人工具返回 null */
export function permissionModule(p: string): ModuleKey | null {
  const key = p.split(":")[0];
  return MODULE_SET.has(key) && p.includes(":") ? (key as ModuleKey) : null;
}

/** 补齐隐含权限：模块内任一动作隐含该模块的查看权限 */
function withImplied(set: Set<Permission>): Set<Permission> {
  for (const p of [...set]) {
    const m = permissionModule(p);
    if (m) set.add(`${m}:view` as Permission);
  }
  return set;
}

/**
 * 把角色上存储的权限点展开为有效的细粒度权限点集合。
 * - version 1（旧版）：按 LEGACY_MAP 展开，同时兼容已写入的细粒度权限点；
 * - version 2：只接受细粒度权限点。
 * 含 admin 时只返回 ["admin"]。
 */
export function expandRolePermissions(raw: readonly string[], version = 1): Permission[] {
  const set = new Set<Permission>();
  for (const p of raw) {
    if (version < 2 && LEGACY_SET.has(p)) for (const x of LEGACY_MAP[p as LegacyPermission]) set.add(x);
    else if (FINE_SET.has(p)) set.add(p as Permission);
  }
  if (set.has("admin")) return ["admin"];
  if (version < 2 && raw.length > 0) {
    set.add("webhook:use");
    set.add("ai:use");
  }
  withImplied(set);
  return ALL_PERMISSIONS.filter((p) => set.has(p));
}

/** 规范化即将保存的细粒度权限列表（去重、补隐含权限、按目录排序；admin 独占） */
export function normalizePermissions(list: readonly string[]): Permission[] {
  const set = new Set<Permission>(list.filter(isPermission));
  if (set.has("admin")) return ["admin"];
  withImplied(set);
  return ALL_PERMISSIONS.filter((p) => set.has(p));
}

/** perms 为有效权限集合（expandRolePermissions / 多角色合并后的结果） */
export function hasPermission(perms: readonly string[], p: Permission): boolean {
  return perms.includes("admin") || perms.includes(p);
}

export function isSuperAdminPermissions(perms: readonly string[]): boolean {
  return perms.includes("admin");
}

export function parsePermissions(json: string | null | undefined): string[] {
  try {
    const v = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 后台设置子模块与所需权限（设置侧边栏、手机「管理后台」入口、/settings 默认跳转共用） */
export const SETTINGS_ADMIN_PAGES = [
  { href: "/settings/members", label: "成员", perm: "settings:members", group: "组织管理" },
  { href: "/settings/departments", label: "部门", perm: "settings:departments", group: "组织管理" },
  { href: "/settings/roles", label: "角色权限", perm: "settings:roles", group: "组织管理" },
  { href: "/settings/apps", label: "应用管理", perm: "settings:apps", group: "系统" },
  { href: "/settings/company", label: "公司信息", perm: "settings:apps", group: "系统" },
  { href: "/settings/update", label: "版本与更新", perm: "settings:apps", group: "系统" },
  { href: "/settings/audit", label: "操作审计", perm: "settings:audit", group: "系统" },
] as const satisfies readonly { href: string; label: string; perm: Permission; group: string }[];

/** 当前用户可进入的第一个后台子页面，没有则为 null */
export function firstAdminPage(perms: readonly string[]): string | null {
  return SETTINGS_ADMIN_PAGES.find((p) => hasPermission(perms, p.perm))?.href ?? null;
}
