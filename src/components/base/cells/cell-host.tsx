"use client";

/**
 * 单元格宿主上下文：BaseWorkspace（及宿主页面）向所有视图里的 BaseCell 下发表级能力，
 * 免得在表格 / 看板 / 画廊 / 行详情之间逐层透传：Base 关联目标的按需搜索、关联胶囊跳转、消息来源胶囊的自定义渲染等。
 */
import { createContext, useContext, type ReactNode } from "react";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import type { RelationTarget } from "../lib/table-client";

export interface BaseCellHost {
  /** 按关键字搜索某行某个关联字段的可选目标（server / base 模式下 relatedTables 为空，接 client.searchRelationTargets） */
  searchRelationTargets?: (field: FieldDefinition, row: RowDTO, q: string) => Promise<RelationTarget[]>;
  /** 关联胶囊的跳转地址；缺省按 defaultRelationHref，返回 null 时胶囊不可点 */
  relationHref?: (field: FieldDefinition, targetId: string) => string | null;
  /** 关联为空时的占位文字（如「所属项目」为空即「独立任务」）；返回 null 用默认的「—」 */
  relationEmptyLabel?: (field: FieldDefinition) => string | null;
  /** 消息来源单元格的自定义渲染（如任务中心按查看者解析「会话名 · 发送人」并支持回跳） */
  renderImSource?: (row: RowDTO, variant: "cell" | "detail") => ReactNode;
  /** 双击行标题打开行详情（单击仍进入标题编辑） */
  openRowOnTitleDoubleClick?: boolean;
}

const BaseCellHostContext = createContext<BaseCellHost>({});

export const BaseCellHostProvider = BaseCellHostContext.Provider;

export function useBaseCellHost(): BaseCellHost {
  return useContext(BaseCellHostContext);
}
