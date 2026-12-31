/**
 * 动作注册表：按业务域汇总动作定义，参数 Schema 以 Zod v4 单源定义，
 * 经 z.toJSONSchema 导出给 OpenAI / Anthropic / Gemini function calling 与 Hermes MCP tools/list。
 */
import { z } from "zod";
import { AI_ACTION_DEFS, aiActionMeta, type AiActionName } from "./catalog";
import type { ActionDef } from "./types";
import { ToolDenied } from "../tools/context";
import { imActions } from "./domains/im";
import { docsActions } from "./domains/docs";
import { calendarActions } from "./domains/calendar";
import { oaActions } from "./domains/oa";
import { pmsActions } from "./domains/pms";
import { taskAttachmentActions } from "./domains/pms-attachments";
import { crmActions } from "./domains/crm";
import { orgActions } from "./domains/org";
import { databaseActions } from "./domains/database";
import { workflowActions } from "./domains/workflow";
import { planActions } from "./domains/plan";

const ALL: ActionDef[] = [...imActions, ...docsActions, ...databaseActions, ...calendarActions, ...oaActions, ...pmsActions, ...taskAttachmentActions, ...crmActions, ...orgActions, ...workflowActions, ...planActions];

const REGISTRY = new Map<string, ActionDef>(ALL.map((d) => [d.name, d]));

// 目录与实现必须一一对应（缺少实现或重复定义时启动即报错，单测也会覆盖）
for (const d of AI_ACTION_DEFS) if (!REGISTRY.has(d.name)) throw new Error(`[ai] 动作 ${d.name} 缺少实现`);
if (REGISTRY.size !== ALL.length || REGISTRY.size !== AI_ACTION_DEFS.length) throw new Error("[ai] 动作注册表与目录不一致");

export function actionDef(name: string): ActionDef | undefined {
  return REGISTRY.get(name);
}

export function allActionDefs(): ActionDef[] {
  return ALL;
}

type JsonSchema = { type?: string; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema; [k: string]: unknown };

const schemaCache = new Map<string, JsonSchema>();

/** 动作参数的 JSON Schema（去掉 $schema；顶层始终为 object） */
export function actionParameters(name: AiActionName): JsonSchema {
  let s = schemaCache.get(name);
  if (!s) {
    const def = REGISTRY.get(name)!;
    const rest = { ...(z.toJSONSchema(def.schema, { io: "input" }) as JsonSchema) };
    delete rest.$schema;
    s = { ...rest, type: "object", properties: rest.properties ?? {} };
    schemaCache.set(name, s);
  }
  return s;
}

const RISK_NOTES = {
  L0: "（只读：仅返回当前用户有权查看的数据）",
  L1: "（低风险：直接执行并在会话中发出回执卡，用户 10 分钟内可一键撤销）",
  L2: "（生成待确认卡片，用户本人确认后才会执行）",
  L3: "（高风险：只生成强确认卡片，必须由用户本人在卡片上二次确认后才执行，不能替用户确认）",
} as const;

export function actionDescription(name: AiActionName): string {
  const m = aiActionMeta(name)!;
  const note = m.risk === "dynamic" ? `（${m.riskHint ?? "按目标动态判定风险等级"}）` : RISK_NOTES[m.risk];
  return `${m.label}：${m.description}${note}`;
}

/** 模型常见的参数偏差：数字 / 布尔写成字符串、对象 / 数组写成 JSON 字符串（Gemini）、可选字段传 null、多余字段 */
export function normalizeArgs(name: AiActionName, raw: Record<string, unknown>): Record<string, unknown> {
  const props = actionParameters(name).properties ?? {};
  const out: Record<string, unknown> = {};
  for (const [k, v0] of Object.entries(raw)) {
    const p = props[k];
    if (!p || v0 === null || v0 === undefined) continue;
    let v = v0;
    if (typeof v === "string") {
      const t = v.trim();
      if ((p.type === "number" || p.type === "integer") && t && Number.isFinite(Number(t))) v = Number(t);
      else if (p.type === "boolean" && (t === "true" || t === "false")) v = t === "true";
      else if (p.type === "object" && t.startsWith("{")) v = safeJson(t) ?? v;
      else if (p.type === "array") v = t.startsWith("[") ? (safeJson(t) ?? v) : t.split(/[,，、\n]+/).map((x) => x.trim()).filter(Boolean);
    } else if (typeof v === "number" && p.type === "string") v = String(v);
    if (p.type === "array" && Array.isArray(v) && p.items?.type === "object") v = v.map((item) => normalizeObjectItem(p.items!, item));
    out[k] = v;
  }
  return out;
}

/** 对象数组的元素（如复合计划的 steps）：没有 properties 的对象字段被 Gemini 当作 JSON 字符串传来时解析回对象 */
function normalizeObjectItem(schema: JsonSchema, item: unknown): unknown {
  // Gemini 把没有 properties 的对象元素（如多维表格的一行记录）当作 JSON 字符串传来
  if (typeof item === "string" && item.trim().startsWith("{")) return safeJson(item.trim()) ?? item;
  if (!item || typeof item !== "object" || Array.isArray(item) || !schema.properties) return item;
  const out: Record<string, unknown> = { ...(item as Record<string, unknown>) };
  for (const [k, ps] of Object.entries(schema.properties)) {
    const v = out[k];
    if (ps.type === "object" && !ps.properties && typeof v === "string" && v.trim().startsWith("{")) out[k] = safeJson(v.trim()) ?? v;
    if (v === null) delete out[k];
  }
  return out;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** 按动作的 Zod Schema 校验参数，失败时把原因返回给模型 */
export function parseActionInput(def: ActionDef, raw: Record<string, unknown>): unknown {
  const r = def.schema.safeParse(normalizeArgs(def.name, raw));
  if (r.success) return r.data;
  const issues = r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "参数"}：${i.message}`);
  throw new ToolDenied(`参数不合法：${issues.join("；")}`, { code: "invalid_input" });
}
