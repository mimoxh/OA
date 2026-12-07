/**
 * 项目管理应用的完整模板：在 core/builtin-apps 的登记信息之上声明四张实体表的系统字段与预置视图。
 * 系统字段不落库（BaseTable.fields 只存用户扩展列与改名覆盖）；预置视图 id 为 preset_<key>，对所有用户共享。
 */
import { PMS_APP_TEMPLATE } from "@/lib/base/core/builtin-apps";
import type { BaseAppTemplate, BaseTableTemplate, FieldDefinition } from "@/lib/base/core/types";
import { MILESTONE_STATUS, PROJECT_STATUS, TASK_PRIORITY, TASK_STATUS, type StatusMeta } from "@/lib/labels";
import type { OptionColor } from "@/lib/docs/database/types";

function options<T extends string>(meta: Record<T, StatusMeta>): { id: T; name: string; color: OptionColor }[] {
  return (Object.keys(meta) as T[]).map((id) => ({ id, name: meta[id].label, color: meta[id].color as OptionColor }));
}

const sys = (id: string, name: string, type: FieldDefinition["type"], key: string, lock: "full" | "schema", extra: Partial<FieldDefinition> = {}): FieldDefinition => ({
  id,
  name,
  type,
  system: { key, lock },
  ...extra,
});

// ── 任务表 ──

const TASK_FIELDS: FieldDefinition[] = [
  sys("sys_title", "标题", "title", "title", "full"),
  sys("sys_code", "编号", "autonumber", "code", "full", { autonumber: {} }),
  sys("sys_status", "状态", "select", "status", "full", { options: options(TASK_STATUS) }),
  sys("sys_priority", "优先级", "select", "priority", "full", { options: options(TASK_PRIORITY) }),
  sys("sys_assignee", "负责人", "person", "assigneeId", "schema", { person: { multiple: false, scope: "org" } }),
  sys("sys_collaborators", "协作人", "person", "collaborators", "schema", { person: { multiple: true, scope: "org" } }),
  sys("sys_reporter", "创建人", "created_by", "reporterId", "full"),
  sys("sys_project", "所属项目", "relation", "projectId", "schema", { relation: { databaseId: "pms.project", tableKind: "base", limit: "one", pairedPropertyId: "", owner: true } }),
  sys("sys_milestone", "里程碑", "relation", "milestoneId", "schema", { relation: { databaseId: "pms.milestone", tableKind: "base", limit: "one", pairedPropertyId: "", owner: false } }),
  sys("sys_parent", "父任务", "relation", "parentId", "schema", { relation: { databaseId: "pms.task", tableKind: "base", limit: "one", pairedPropertyId: "", owner: false } }),
  sys("sys_startDate", "开始日期", "date", "startDate", "schema"),
  sys("sys_dueDate", "截止日期", "date", "dueDate", "schema"),
  sys("sys_estimateHours", "预估工时", "number", "estimateHours", "schema"),
  sys("sys_description", "任务描述", "text", "description", "schema"),
  sys("sys_attachments", "附件与资料", "text", "attachments", "full"),
  sys("sys_deliverable", "交付物", "deliverable", "deliverable", "schema", { deliverable: {} }),
  sys("sys_imSource", "消息来源", "im_source", "imSource", "full"),
  sys("sys_completedAt", "完成时间", "date", "completedAt", "full"),
  sys("sys_createdAt", "创建时间", "created_time", "createdAt", "full"),
  sys("sys_updatedAt", "更新时间", "updated_time", "updatedAt", "full"),
];

const TASK_TABLE: BaseTableTemplate = {
  key: "task",
  name: "任务",
  icon: "✅",
  source: "entity",
  entityKey: "pms.task",
  fields: TASK_FIELDS,
  views: [
    {
      key: "mine",
      name: "我的任务",
      type: "table",
      config: {
        filters: [
          { propertyId: "sys_assignee", operator: "equals", value: "@me" },
          { propertyId: "sys_status", operator: "not_equals", value: "DONE" },
        ],
        sorts: [{ propertyId: "sys_dueDate", direction: "asc" }],
      },
    },
    { key: "created", name: "我创建的", type: "table", config: { filters: [{ propertyId: "sys_reporter", operator: "equals", value: "@me" }] } },
    { key: "collab", name: "我协作的", type: "table", config: { filters: [{ propertyId: "sys_collaborators", operator: "contains", value: "@me" }] } },
    { key: "standalone", name: "独立任务", type: "table", config: { filters: [{ propertyId: "sys_project", operator: "is_empty" }] } },
    { key: "all", name: "全部任务", type: "table" },
    { key: "board", name: "状态看板", type: "board", config: { groupPropertyId: "sys_status" } },
    { key: "gantt", name: "甘特", type: "gantt", config: { datePropertyId: "sys_startDate", endDatePropertyId: "sys_dueDate" } },
  ],
};

// ── 项目表 ──

const PROJECT_TABLE: BaseTableTemplate = {
  key: "project",
  name: "项目",
  icon: "🚀",
  source: "entity",
  entityKey: "pms.project",
  fields: [
    sys("sys_title", "项目名称", "title", "name", "full"),
    sys("sys_code", "编号", "autonumber", "code", "full", { autonumber: {} }),
    sys("sys_status", "状态", "select", "status", "full", { options: options(PROJECT_STATUS) }),
    sys("sys_owner", "负责人", "person", "ownerId", "schema", { person: { multiple: false, scope: "org" } }),
    sys("sys_visibility", "可见性", "select", "visibility", "full", {
      options: [
        { id: "PRIVATE", name: "私有", color: "gray" },
        { id: "PUBLIC", name: "公开", color: "green" },
      ],
    }),
    sys("sys_startDate", "开始日期", "date", "startDate", "schema"),
    sys("sys_endDate", "结束日期", "date", "endDate", "schema"),
    sys("sys_budget", "预算（元）", "number", "budget", "schema"),
    sys("sys_description", "项目描述", "text", "description", "schema"),
    sys("sys_createdAt", "创建时间", "created_time", "createdAt", "full"),
    sys("sys_updatedAt", "更新时间", "updated_time", "updatedAt", "full"),
  ],
  views: [{ key: "all", name: "全部项目", type: "table" }],
};

// ── 里程碑表 ──

const MILESTONE_TABLE: BaseTableTemplate = {
  key: "milestone",
  name: "里程碑",
  icon: "🚩",
  source: "entity",
  entityKey: "pms.milestone",
  fields: [
    sys("sys_title", "名称", "title", "name", "full"),
    sys("sys_project", "所属项目", "relation", "projectId", "full", { relation: { databaseId: "pms.project", tableKind: "base", limit: "one", pairedPropertyId: "", owner: true } }),
    sys("sys_status", "状态", "select", "status", "full", { options: options(MILESTONE_STATUS) }),
    sys("sys_dueDate", "截止日期", "date", "dueDate", "schema"),
    sys("sys_description", "描述", "text", "description", "schema"),
    sys("sys_createdAt", "创建时间", "created_time", "createdAt", "full"),
  ],
  views: [{ key: "all", name: "全部里程碑", type: "table" }],
};

// ── 工时表 ──

const TIMELOG_TABLE: BaseTableTemplate = {
  key: "timelog",
  name: "工时",
  icon: "⏱️",
  source: "entity",
  entityKey: "pms.timelog",
  fields: [
    sys("sys_title", "工时", "title", "title", "full"),
    sys("sys_task", "任务", "relation", "taskId", "full", { relation: { databaseId: "pms.task", tableKind: "base", limit: "one", pairedPropertyId: "", owner: true } }),
    sys("sys_user", "登记人", "person", "userId", "full", { person: { multiple: false, scope: "org" } }),
    sys("sys_hours", "工时（小时）", "number", "hours", "schema"),
    sys("sys_date", "日期", "date", "date", "schema"),
    sys("sys_note", "工作说明", "text", "note", "schema"),
    sys("sys_createdAt", "创建时间", "created_time", "createdAt", "full"),
  ],
  views: [
    { key: "all", name: "全部工时", type: "table" },
    { key: "mine", name: "我的工时", type: "table", config: { filters: [{ propertyId: "sys_user", operator: "equals", value: "@me" }] } },
  ],
};

export const PMS_TEMPLATE: BaseAppTemplate = {
  ...PMS_APP_TEMPLATE,
  tables: [TASK_TABLE, PROJECT_TABLE, MILESTONE_TABLE, TIMELOG_TABLE],
};
