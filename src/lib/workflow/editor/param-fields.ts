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
export type ParamControl =
  | { kind: "text"; multiline: boolean }
  | { kind: "number"; integer: boolean; min?: number; max?: number }
  | { kind: "switch" }
  /** time：带时分，写成 YYYY-MM-DD HH:mm */
  | { kind: "date"; time: boolean }
  | { kind: "select"; options: { value: Scalar; label: string }[]; multiple: boolean }
  | { kind: "ref"; entity: RefEntity; multiple: boolean }
  /** 没有合适的控件，只能写表达式 */
  | { kind: "expression" };

export type ParamField = { key: string; label: string | null; description: string | null; required: boolean; type: TypeDecl; control: ParamControl };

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

function controlOf(s: Record<string, unknown>, hint: ParamHint, multiple = false): ParamControl {
  const values = Array.isArray(s.enum) ? s.enum.filter((v) => v !== null) : isScalar(s.const) ? [s.const] : [];
  if (values.length) return values.every(isScalar) ? { kind: "select", multiple, options: values.map((value) => ({ value, label: hint.labels?.[String(value)] ?? String(value) })) } : { kind: "expression" };
  if (s.type === "string" && hint.ref) return { kind: "ref", entity: hint.ref, multiple };
  if (s.type === "array" && !multiple) return controlOf(withoutNull(s.items), hint, true);
  if (multiple) return { kind: "expression" };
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
      return { kind: "expression" };
  }
}

/** JSON Schema 的顶层参数 → 表单字段，顺序与声明一致。声明可以来自外部，认不出的部分只能写表达式，不抛错 */
export function paramFieldsOf(schema: unknown, hintOf: (key: string, schema: Record<string, unknown>) => ParamHint = () => ({})): ParamField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(schema.properties).flatMap(([key, raw]) => {
    if (isReservedKey(key)) return [];
    const s = withoutNull(raw);
    return [{ key, label: str(s.title), description: str(s.description), required: required.includes(key), type: typeDeclOf(s), control: controlOf(s, hintOf(key, s)) }];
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
  if (control.kind === "expression" || !source.trim()) return null;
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

/** 系统生成的编号（cuid）。旧流程里手写的姓名、项目编号不是，要继续按原文显示 */
export const isOpaqueId = (s: string) => /^c(?=.*\d)[a-z0-9]{20,31}$/.test(s);

/** 参数里写死的对象；变量为空 */
export function refValues(control: ParamControl, source: string): string[] {
  const v = control.kind === "ref" ? sourceToFixed(control, source) : null;
  return v === null ? [] : (typeof v === "object" ? v : [v]).map(String);
}
