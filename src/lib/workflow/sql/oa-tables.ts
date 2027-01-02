/**
 * SQL 节点能查询的 OA 业务表。只有这里写明的表和列会装进查询用的内存副本，schema 新增的字段默认不可见。
 *
 * - 不开放电话、邮箱、地址、备注等自由文本、成本价与凭据；加列等于扩大对外开放的数据，要由人确认，并同步测试里的完整清单。
 * - 新增 Prisma 模型时必须在 FORBIDDEN 或 OA_TABLES 里归类，否则类型检查和测试都会失败。
 * - 每张表的行范围在 server/nodes/sql.ts。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { Permission } from "@/lib/permissions";

type Model = Prisma.ModelName;
type OaTable = {
  model: Model;
  label: string;
  /** 与对应页面相同的权限；null 表示有 workflow:manage 即可 */
  permission: Permission | null;
  columns: readonly string[];
  /** 存成员 id 的列：指向当前身份看不到的 Orca Bot 时返回空值 */
  members: readonly string[];
};

const OPEN = {
  oa_project: { model: "Project", label: "项目", permission: "pms:view", columns: ["id", "code", "name", "status", "ownerId", "customerId", "startDate", "endDate", "budget", "createdAt"], members: ["ownerId"] },
  oa_task: { model: "Task", label: "项目任务", permission: "pms:view", columns: ["id", "no", "projectId", "milestoneId", "title", "status", "priority", "assigneeId", "reporterId", "startDate", "dueDate", "estimateHours", "completedAt", "createdAt"], members: ["assigneeId", "reporterId"] },
  oa_customer: { model: "Customer", label: "客户", permission: "crm:view", columns: ["id", "code", "name", "industry", "level", "status", "source", "ownerId", "createdAt", "updatedAt"], members: ["ownerId"] },
  oa_opportunity: { model: "Opportunity", label: "商机", permission: "crm:view", columns: ["id", "name", "customerId", "amount", "stage", "probability", "expectedCloseDate", "ownerId", "createdAt"], members: ["ownerId"] },
  oa_sales_order: { model: "SalesOrder", label: "销售订单", permission: "erp:view", columns: ["id", "no", "customerId", "warehouseId", "status", "totalAmount", "orderDate", "createdById", "createdAt"], members: ["createdById"] },
  oa_invoice: { model: "Invoice", label: "应收应付", permission: "finance:view", columns: ["id", "no", "type", "customerId", "supplierId", "salesOrderId", "purchaseOrderId", "amount", "paidAmount", "status", "dueDate", "createdAt"], members: [] },
  oa_payment: { model: "Payment", label: "收付款", permission: "finance:view", columns: ["id", "no", "invoiceId", "amount", "method", "paidAt", "createdById", "createdAt"], members: ["createdById"] },
  oa_inventory: { model: "Inventory", label: "库存", permission: "wms:view", columns: ["id", "productId", "warehouseId", "locationId", "quantity", "reservedQty", "updatedAt"], members: [] },
  oa_product: { model: "Product", label: "产品", permission: "erp:view", columns: ["id", "sku", "name", "category", "unit", "spec", "price", "safetyStock", "active"], members: [] },
  oa_user: { model: "User", label: "成员（仅姓名与部门）", permission: null, columns: ["id", "name", "departmentId", "active"], members: [] },
} as const satisfies Record<string, OaTable>;

export type OaTableName = keyof typeof OPEN;
export const OA_TABLES: Readonly<Record<OaTableName, OaTable>> = OPEN;
export const isOaTable = (name: string): name is OaTableName => Object.hasOwn(OA_TABLES, name);

/** 每表最多装入这么多行，超出就报错，不返回部分合计。server/workers/workflow-sql.ts 里有同样的上限 */
export const MAX_OA_TABLE_ROWS = 100_000;

// ───────────── 全部模型的归类 ─────────────

type ForbiddenModel = Exclude<Model, (typeof OPEN)[OaTableName]["model"]>;

const ACCOUNT = "账号、角色与系统设置";
const NOTICE = "通知与审计";
const DOC = "文档、知识库与私有空间";
const APPROVAL = "审批内容";
const PERSONAL = "个人日程与公告阅读记录";
const CONTACT = "联系人、司机等个人信息，或含地址的单据";
const TEXT = "以自由文本为主的业务记录";
const LATER = "业务明细与基础资料，首版不开放";
const CHAT = "聊天、通话与附件";
const WEBHOOK = "外部连接与凭据";
const AI = "AI 会话、草稿、配置与凭据";
const BASE = "多维表格与交付物内容，权限按空间单独计算";
const ORCA = "Orca 主机、Bot 与会话";
const WORKFLOW = "工作流自身的定义、连接与运行数据";

const FORBIDDEN: Record<ForbiddenModel, string> = {
  Role: ACCOUNT, UserRole: ACCOUNT, Department: ACCOUNT, Sequence: ACCOUNT, AppSetting: ACCOUNT, Appearance: ACCOUNT, ImageUpdateState: ACCOUNT,
  Notification: NOTICE, AuditLog: NOTICE,
  Space: DOC, SpaceMember: DOC, Document: DOC, DatabaseSchema: DOC, DatabaseSchemaVersion: DOC, DatabaseRowLink: DOC, DocumentFavorite: DOC, DocumentRecent: DOC, DocumentVersion: DOC, DocumentLink: DOC, DocumentAttachment: DOC,
  ApprovalFlow: APPROVAL, ApprovalInstance: APPROVAL, ApprovalTask: APPROVAL,
  Announcement: PERSONAL, AnnouncementRead: PERSONAL, CalendarEvent: PERSONAL, EventAttendee: PERSONAL, CalendarSyncPreference: PERSONAL,
  Contact: CONTACT, Driver: CONTACT, Supplier: CONTACT, TransportOrder: CONTACT, TransportEvent: CONTACT, ContactRemark: CONTACT,
  Comment: TEXT, FollowUp: TEXT, TimeLog: TEXT,
  PurchaseOrder: LATER, PurchaseOrderItem: LATER, SalesOrderItem: LATER, Account: LATER, JournalEntry: LATER, JournalLine: LATER, Warehouse: LATER, Location: LATER, InboundOrder: LATER, InboundItem: LATER, OutboundOrder: LATER, OutboundItem: LATER, StockMovement: LATER, Vehicle: LATER, Route: LATER,
  ProjectMember: LATER, Milestone: LATER, TaskType: LATER, TaskCollaborator: LATER,
  TaskAttachment: CHAT, Conversation: CHAT, ConversationMember: CHAT, Message: CHAT, MessageReaction: CHAT, Attachment: CHAT, CallSession: CHAT,
  WebhookConnector: WEBHOOK, WebhookConversationConfig: WEBHOOK, WebhookDeliveryLog: WEBHOOK, CalendarAccount: WEBHOOK, CalendarSyncLink: WEBHOOK, CalendarSyncLog: WEBHOOK, CalendarDeviceCredential: WEBHOOK,
  AiProvider: AI, AiAgent: AI, AiHermesProfile: AI, AiConversationState: AI, AiActionDraft: AI, AiActionPlan: AI, AiTrustPolicy: AI, AiMcpCredential: AI, AiMcpGrant: AI, AiHermesPairToken: AI, AiHermesPushConfig: AI, AiHermesPushTarget: AI, AiHermesPushLog: AI,
  AiAgentProactiveConfig: AI, AiAgentProactiveTarget: AI, AiAgentProactiveTask: AI, AiAgentProactiveLog: AI, AiModelCapability: AI, AiModelDefault: AI, AiDocEmbedding: AI,
  BaseApp: BASE, BaseTable: BASE, BaseView: BASE, BaseDeliverableVersion: BASE, BaseDeliverableEmbedding: BASE,
  OrcaCatalogSnapshot: ORCA, OrcaCustomModel: ORCA, OrcaCatalogSyncKey: ORCA, OrcaBridgeNode: ORCA, OrcaBridgePairToken: ORCA, OrcaHost: ORCA, OrcaRepo: ORCA, OrcaBot: ORCA, OrcaSession: ORCA, OrcaSessionEntry: ORCA,
  ProjectOrcaBinding: ORCA, ProjectOrcaBot: ORCA, OrcaBotVirtualUser: ORCA, OrcaBotGrant: ORCA, TaskOrcaRun: ORCA, TaskOrcaEvent: ORCA, OrcaCommand: ORCA, OrcaInstance: ORCA, OrcaPeerLink: ORCA, OrcaProject: ORCA,
  OrcaProjectMergeOverride: ORCA, OrcaProjectMergeSuggestion: ORCA, OrcaHostSetup: ORCA, OrcaWorktree: ORCA, OrcaBotItem: ORCA, OrcaBotItemLink: ORCA, OrcaAutomation: ORCA, OrcaRun: ORCA, OrcaWorker: ORCA,
  OrcaImThreadBinding: ORCA, OrcaTaskLink: ORCA, OrcaNativeGroup: ORCA, OrcaNativeGroupMember: ORCA, OrcaGroupBotMember: ORCA, OrcaGroupBranch: ORCA, OrcaGroupBranchRead: ORCA,
  Workflow: WORKFLOW, WorkflowMember: WORKFLOW, WorkflowVersion: WORKFLOW, WorkflowRun: WORKFLOW, WorkflowNodeRun: WORKFLOW, WorkflowTrigger: WORKFLOW, WorkflowEvent: WORKFLOW, WorkflowConnection: WORKFLOW,
  WorkflowMcpServer: WORKFLOW, WorkflowMcpTool: WORKFLOW, WorkflowSkill: WORKFLOW, WorkflowSkillRevision: WORKFLOW, WorkflowTriggerHistory: WORKFLOW, WorkflowDatabase: WORKFLOW, WorkflowAiUsage: WORKFLOW, WorkflowWebhook: WORKFLOW,
};

export type ModelAccess = { access: "open"; table: OaTableName; columns: readonly string[] } | { access: "forbidden"; reason: string };

/** 每个 Prisma 模型是开放（及开放的列）还是禁止 */
export const MODEL_ACCESS: Readonly<Record<string, ModelAccess>> = {
  ...Object.fromEntries(Object.entries(FORBIDDEN).map(([model, reason]) => [model, { access: "forbidden", reason } as const])),
  ...Object.fromEntries((Object.keys(OPEN) as OaTableName[]).map((table) => [OPEN[table].model, { access: "open", table, columns: OPEN[table].columns } as const])),
};
