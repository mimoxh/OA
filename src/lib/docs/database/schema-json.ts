/**
 * 多维表格的结构 / 行属性 JSON 解析与业务错误（纯模块，不依赖数据库与 next/*）：
 * HTTP 接口（./server）、记录读写服务（./rows）与 AI 动作网关共用。
 */
import { defaultDatabaseSchema } from "./engine";
import type { DatabaseView, PropertyDefinition, RowProperties } from "./types";

export class DatabaseError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export function parseSchemaJson(rawProps: string, rawViews: string): {
  properties: PropertyDefinition[];
  views: DatabaseView[];
} {
  try {
    const properties = JSON.parse(rawProps);
    const views = JSON.parse(rawViews);
    return {
      properties: Array.isArray(properties) ? (properties as PropertyDefinition[]) : [],
      views: Array.isArray(views) ? (views as DatabaseView[]) : [],
    };
  } catch {
    return defaultDatabaseSchema();
  }
}

export function parseRowPropsJson(raw: string): RowProperties {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as RowProperties) : {};
  } catch {
    return {};
  }
}
