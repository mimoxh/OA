import type { BaseAppTemplate } from "./types";

/** 项目管理：四张表都映射到已有的业务实体，BaseTable.fields 只保存用户添加的扩展列 */
export const PMS_APP_TEMPLATE: BaseAppTemplate = {
  key: "pms",
  name: "项目管理",
  icon: "🚀",
  color: "#2383e2",
  description: "项目、任务、里程碑与工时",
  kind: "builtin",
  moduleKey: "pms",
  version: 1,
  tables: [
    { key: "task", name: "任务", icon: "✅", source: "entity", entityKey: "pms.task", fields: [] },
    { key: "project", name: "项目", icon: "🚀", source: "entity", entityKey: "pms.project", fields: [] },
    { key: "milestone", name: "里程碑", icon: "🚩", source: "entity", entityKey: "pms.milestone", fields: [] },
    { key: "timelog", name: "工时", icon: "⏱️", source: "entity", entityKey: "pms.timelog", fields: [] },
  ],
};

export const BUILTIN_APP_TEMPLATES = {
  pms: PMS_APP_TEMPLATE,
} as const satisfies Record<string, BaseAppTemplate>;

export type BuiltinAppKey = keyof typeof BUILTIN_APP_TEMPLATES;

export function isBuiltinAppKey(key: string): key is BuiltinAppKey {
  return Object.hasOwn(BUILTIN_APP_TEMPLATES, key);
}
