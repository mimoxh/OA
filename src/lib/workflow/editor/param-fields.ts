/**
 * 参数表单：把参数声明换算成控件，把控件里的固定值换算成表达式。不依赖 React，前后端共用。
 *
 * 定义里只存表达式字符串，「固定值」与「变量」是显示方式：能读成同类固定值的显示控件，其余原样显示表达式。
 */
import { ExpressionError, parseExpression } from "../core/expression";
import { isReservedKey, type Expr } from "../core/expression/ast";
import type { TypeDecl } from "../core/types";

/** 可以选择的 OA 对象，保存的是编号 */
export const REF_ENTITIES = ["user", "project", "document"] as const;
export type RefEntity = (typeof REF_ENTITIES)[number];
export type RefOption = { id: string; name: string; detail: string | null; avatarColor?: string };

type Scalar = string | number | boolean;
export type JsonValue = Scalar | null | JsonValue[] | { [key: string]: JsonValue };
export type ParamControl =
  | { kind: "text"; multiline: boolean }
  | { kind: "number"; integer: boolean; min?: number; max?: number }
  | { kind: "switch" }
  /** time：带时分，写成 YYYY-MM-DD HH:mm */
  | { kind: "date"; time: boolean }
  | { kind: "select"; options: { value: Scalar; label: string }[]; multiple: boolean }
  | { kind: "ref"; entity: RefEntity; multiple: boolean }
  | { kind: "object"; fields: ParamField[] }
  | { kind: "list"; item: ParamControl }
  /** 声明太复杂，直接填 JSON */
  | { kind: "json" }
  /** 没有声明，只能写表达式 */
  | { kind: "expression" };

/** default 是声明里写的默认值，与控件对不上的不采用 */
export type ParamField = { key: string; label: string | null; description: string | null; required: boolean; type: TypeDecl; control: ParamControl; default?: JsonValue };

/** 声明里看不出来、由调用方补充的信息。不从声明里读：MCP 的声明来自外部，不能让它自称要填的是人员 */
export type ParamHint = { ref?: RefEntity; date?: "date" | "time"; labels?: Readonly<Record<string, string>> };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown) => (typeof v === "number" && Math.abs(v) < Number.MAX_SAFE_INTEGER ? v : undefined);

/** 可空类型去掉空值这一种 */
function withoutNull(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  if (Array.isArray(raw.type)) {
    const types = raw.type.filter((t) => t !== "null");
    return { ...raw, type: types.length === 1 ? types[0] : undefined };
  }
  const union = raw.anyOf ?? raw.oneOf;
  if (!Array.isArray(union)) return raw;
  const rest = union.filter((x) => !(isRecord(x) && x.type === "null"));
  return rest.length === 1 && isRecord(rest[0]) ? { ...raw, ...rest[0] } : {};
}

/** 转成流程的类型；表达不了的（联合类型、含选填字段的对象）为 any，取值由接收方自己的声明把关 */
export function typeDeclOf(s: unknown): TypeDecl {
  if (!isRecord(s)) return { type: "any" };
  switch (s.type) {
    case "string":
    case "number":
    case "boolean":
      return { type: s.type };
    case "integer":
      return { type: "number" };
    case "array":
      return { type: "array", items: typeDeclOf(s.items) };
    case "object": {
      const fields = Object.entries(isRecord(s.properties) ? s.properties : {});
      const required = Array.isArray(s.required) ? s.required : [];
      return fields.length && fields.every(([key]) => required.includes(key)) ? { type: "object", fields: fields.map(([key, p]) => ({ key, type: typeDeclOf(p) })) } : { type: "any" };
    }
    default:
      return { type: "any" };
  }
}

const isScalar = (v: unknown): v is Scalar => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
/** 超过这个长度的文本用多行输入框 */
const ONE_LINE = 200;
/** 对象与列表最多逐层展开几层，面板很窄，再深的填 JSON */
const MAX_NESTING = 3;
/** 出现这些写法时，逐个字段填写表达不了全部约束 */
const COMPLEX = ["$ref", "allOf", "anyOf", "oneOf", "not", "if", "patternProperties", "dependentRequired", "dependentSchemas", "prefixItems"];
const JSON_INPUT: ParamControl = { kind: "json" };

function nestedControl(s: Record<string, unknown>, depth: number): ParamControl {
  if (depth >= MAX_NESTING || COMPLEX.some((k) => s[k] !== undefined)) return JSON_INPUT;
  if (s.type === "array") return isRecord(s.items) ? { kind: "list", item: controlOf(withoutNull(s.items), {}, depth + 1) } : JSON_INPUT;
  const fields = s.type === "object" ? fieldsOf(s, () => ({}), depth + 1) : [];
  return fields.length ? { kind: "object", fields } : JSON_INPUT;
}

function controlOf(s: Record<string, unknown>, hint: ParamHint, depth: number): ParamControl {
  if (s.type === "array" && isRecord(s.items)) {
    // 从固定范围里选几个，用一个控件就够
    const item = controlOf(withoutNull(s.items), hint, depth + 1);
    if ((item.kind === "select" || item.kind === "ref") && !item.multiple) return { ...item, multiple: true };
  }
  const values = Array.isArray(s.enum) ? s.enum.filter((v) => v !== null) : isScalar(s.const) ? [s.const] : [];
  if (values.length) return values.every(isScalar) ? { kind: "select", multiple: false, options: values.map((value) => ({ value, label: hint.labels?.[String(value)] ?? String(value) })) } : JSON_INPUT;
  if (s.type === "string" && hint.ref) return { kind: "ref", entity: hint.ref, multiple: false };
  switch (s.type) {
    case "string": {
      const date = hint.date ?? (s.format === "date" ? "date" : null);
      return date ? { kind: "date", time: date === "time" } : { kind: "text", multiline: typeof s.maxLength === "number" && s.maxLength > ONE_LINE };
    }
    case "number":
    case "integer": {
      const [min, max] = [num(s.minimum), num(s.maximum)];
      return { kind: "number", integer: s.type === "integer", ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
    }
    case "boolean":
      return { kind: "switch" };
    default:
      return nestedControl(s, depth);
  }
}

type HintOf = (key: string, schema: Record<string, unknown>) => ParamHint;

/** JSON Schema 的参数 → 表单字段，顺序与声明一致。声明可以来自外部，认不出的部分填 JSON，不抛错 */
export const paramFieldsOf = (schema: unknown, hintOf: HintOf = () => ({})): ParamField[] => fieldsOf(schema, hintOf, 0);

function fieldsOf(schema: unknown, hintOf: HintOf, depth: number): ParamField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(schema.properties).flatMap(([key, raw]) => {
    if (isReservedKey(key)) return [];
    const s = withoutNull(raw);
    const control = controlOf(s, hintOf(key, s), depth);
    const given = s.default as JsonValue | undefined;
    return [{ key, label: str(s.title), description: str(s.description), required: required.includes(key), type: typeDeclOf(s), control, ...(given !== undefined && given !== null && fits(control, given) ? { default: given } : {}) }];
  });
}

/** 审批表单的字段 */
export function approvalParamFields(fields: readonly { name: string; label: string; type: string; required: boolean; options?: string[] }[]): ParamField[] {
  const control = ({ type, options = [] }: (typeof fields)[number]): ParamControl => {
    switch (type) {
      case "number":
        return { kind: "number", integer: false, min: 0 };
      case "date":
        return { kind: "date", time: false };
      case "user":
        return { kind: "ref", entity: "user", multiple: false };
      case "select":
        return options.length ? { kind: "select", multiple: false, options: options.map((value) => ({ value, label: value })) } : { kind: "text", multiline: false };
      default:
        return { kind: "text", multiline: type === "textarea" };
    }
  };
  return fields.map((f) => ({ key: f.name, label: f.label, description: null, required: f.required, type: { type: f.type === "number" ? "number" : "string" }, control: control(f) }));
}

// ───────────── 固定值 ↔ 表达式 ─────────────

/** 数字按填写的文字保留，如 1.50 */
export type FixedValue = Scalar | readonly Scalar[];

/** 表达式不支持 \b 与 \f 两种转义 */
const quoted = (s: string) => JSON.stringify(s).replace(/\\(.)/g, (all, c) => (c === "b" ? "\\u0008" : c === "f" ? "\\u000c" : all));
const literal = (v: Scalar) => (typeof v === "string" ? quoted(v) : String(v));

/** 没填为空串，即不传这个参数 */
export function fixedToSource(control: ParamControl, value: FixedValue): string {
  if (typeof value === "object") return value.length ? `[${value.map(literal).join(", ")}]` : "";
  return value === "" ? "" : control.kind === "number" ? String(value).trim() : literal(value);
}

const NUMBER = /^-?\d+(\.\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/;
function isDate(s: string, time: boolean): boolean {
  if (!(time ? DATE_TIME : DATE).test(s)) return false;
  const day = s.slice(0, 10);
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(day);
}
export const isNumberText = (s: string, integer: boolean) => NUMBER.test(s) && !(integer && s.includes("."));

function parsed(source: string): Expr | null {
  try {
    return parseExpression(source);
  } catch (e) {
    if (e instanceof ExpressionError) return null;
    throw e;
  }
}

/** 表达式是这种控件能表示的固定值时返回该值，否则为 null（按变量显示） */
export function sourceToFixed(control: ParamControl, source: string): FixedValue | null {
  if (isStructured(control) || control.kind === "expression" || !source.trim()) return null;
  if (control.kind === "number") return isNumberText(source.trim(), control.integer) ? source.trim() : null;
  const e = parsed(source);
  if (!e) return null;
  /** 选项按值与类型对应，"2" 与 2 不同 */
  const allowed = (v: unknown): v is Scalar => (control.kind === "select" ? control.options.some((o) => o.value === v) : typeof v === "string" && v !== "");
  /** 负数在语法上是取负运算 */
  const valueOf = (x: Expr) => (x.type === "literal" ? x.value : x.type === "unary" && x.op === "-" && x.arg.type === "literal" && typeof x.arg.value === "number" ? -x.arg.value : null);
  if ((control.kind === "select" || control.kind === "ref") && control.multiple) {
    const values = e.type === "array" ? e.items.map(valueOf) : [];
    return values.length && values.every(allowed) ? values : null;
  }
  const v = valueOf(e);
  switch (control.kind) {
    case "switch":
      return typeof v === "boolean" ? v : null;
    case "date":
      return typeof v === "string" && isDate(v, control.time) ? v : null;
    default:
      return allowed(v) ? v : null;
  }
}

// ───────────── 对象、列表与 JSON ─────────────

type Structured = Extract<ParamControl, { kind: "object" | "list" | "json" }>;
export const isStructured = (c: ParamControl): c is Structured => c.kind === "object" || c.kind === "list" || c.kind === "json";

/** JSON 值写成表达式；同一个值总是写成同样的文字 */
export function jsonToSource(v: JsonValue): string {
  if (typeof v === "string") return quoted(v);
  if (Array.isArray(v)) return `[${v.map(jsonToSource).join(",")}]`;
  if (typeof v === "object" && v !== null) return `{${Object.entries(v).map(([k, x]) => `${quoted(k)}:${jsonToSource(x)}`).join(",")}}`;
  return JSON.stringify(v);
}

/** 不含变量与运算的表达式的值，否则为 undefined */
function constantOf(e: Expr): JsonValue | undefined {
  if (e.type === "literal") return e.value;
  if (e.type === "unary") return e.op === "-" && e.arg.type === "literal" && typeof e.arg.value === "number" ? -e.arg.value : undefined;
  if (e.type === "array") {
    const items = e.items.map(constantOf);
    return items.every((x) => x !== undefined) ? items : undefined;
  }
  if (e.type !== "object") return undefined;
  const entries = e.entries.map(({ key, value }) => [key, constantOf(value)] as const);
  return entries.every((x): x is readonly [string, JsonValue] => x[1] !== undefined) ? Object.fromEntries(entries) : undefined;
}

function constant(source: string): JsonValue | undefined {
  const e = source.trim() ? parsed(source) : null;
  return e ? constantOf(e) : undefined;
}

/** 控件能否完整显示这个值；多出的字段显示不了，不能悄悄丢掉 */
function fits(control: ParamControl, v: JsonValue): boolean {
  switch (control.kind) {
    case "json":
      return true;
    case "list":
      return Array.isArray(v) && v.every((x) => fits(control.item, x));
    case "object":
      return isRecord(v) && Object.entries(v).every(([key, x]) => control.fields.some((f) => f.key === key && fits(f.control, x as JsonValue)));
    default:
      return sourceToFixed(control, jsonToSource(v)) !== null;
  }
}

/** 表达式是这种控件能表示的固定值时返回该值，否则为 undefined（按变量显示） */
export function structuredValue(control: ParamControl, source: string): JsonValue | undefined {
  const v = constant(source);
  return v !== undefined && fits(control, v) ? v : undefined;
}

export const isFixed = (control: ParamControl, source: string): boolean => (isStructured(control) ? structuredValue(control, source) !== undefined : sourceToFixed(control, source) !== null);

/** 各字段的表达式拼成对象，没填的不写入；全都没填为空串 */
export function objectSource(fields: Readonly<Record<string, string>>): string {
  const entries = Object.entries(fields).flatMap(([key, source]) => {
    const v = constant(source);
    return v === undefined ? [] : [[key, v] as const];
  });
  return entries.length ? jsonToSource(Object.fromEntries(entries)) : "";
}

/** 各项的表达式拼成列表，空白项不写入；全都空白为空串 */
export function listSource(items: readonly string[]): string {
  const values = items.map(constant).filter((v) => v !== undefined);
  return values.length ? jsonToSource(values) : "";
}

/** 必填参数一开始填什么：声明的默认值；全是选填字段的对象为 {} */
export function initialSource({ control, default: given }: Pick<ParamField, "control" | "default">): string {
  if (given !== undefined) return jsonToSource(given);
  if (control.kind !== "object") return "";
  const required = control.fields.filter((f) => f.required);
  return required.length ? objectSource(Object.fromEntries(required.map((f) => [f.key, initialSource(f)]))) : "{}";
}

/** 系统生成的编号（cuid）。旧流程里手写的姓名、项目编号不是，要继续按原文显示 */
export const isOpaqueId = (s: string) => /^c(?=.*\d)[a-z0-9]{20,31}$/.test(s);

/** 参数里写死的对象；变量为空 */
export function refValues(control: ParamControl, source: string): string[] {
  const v = control.kind === "ref" ? sourceToFixed(control, source) : null;
  return v === null ? [] : (typeof v === "object" ? v : [v]).map(String);
}
