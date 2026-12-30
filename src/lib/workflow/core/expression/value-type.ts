import type { TypeDecl } from "../types";

/** 表达式的静态类型。any 不做静态检查，由求值时把关；nullable 表示可能为 null */
export type ValueType = { nullable?: boolean } & (
  | { kind: "string" | "number" | "boolean" | "null" | "any" }
  | { kind: "array"; item: ValueType }
  | { kind: "object"; fields: ReadonlyMap<string, ValueType> }
);

export const ANY: ValueType = { kind: "any" };
export const STRING: ValueType = { kind: "string" };
export const NUMBER: ValueType = { kind: "number" };
export const BOOLEAN: ValueType = { kind: "boolean" };
export const NULL: ValueType = { kind: "null", nullable: true };
export const arrayOf = (item: ValueType): ValueType => ({ kind: "array", item });
export const objectOf = (fields: Iterable<readonly [string, ValueType]>): ValueType => ({ kind: "object", fields: new Map(fields) });
export const nullable = (t: ValueType): ValueType => ({ ...t, nullable: true });
export const nonNull = (t: ValueType): ValueType => (t.kind === "null" ? ANY : { ...t, nullable: false });

export function typeOfDecl(d: TypeDecl): ValueType {
  if (d.type === "array") return arrayOf(typeOfDecl(d.items));
  if (d.type === "object") return objectOf(d.fields.map((f) => [f.key, typeOfDecl(f.type)] as const));
  return { kind: d.type };
}

/** 忽略 nullable，只看形状能否当 to 用 */
export function isAssignable(from: ValueType, to: ValueType): boolean {
  if (from.kind === "any" || to.kind === "any") return true;
  if (from.kind === "array" && to.kind === "array") return isAssignable(from.item, to.item);
  if (from.kind === "object" && to.kind === "object") {
    return [...to.fields].every(([key, want]) => {
      const got = from.fields.get(key);
      return !!got && (!got.nullable || !!want.nullable) && isAssignable(got, want);
    });
  }
  return from.kind === to.kind;
}

/** 两个分支合并后的类型；形状不同时放宽为 any */
export function unify(a: ValueType, b: ValueType): ValueType {
  const isNullable = !!a.nullable || !!b.nullable;
  if (a.kind === "null") return { ...b, nullable: true };
  if (b.kind === "null") return { ...a, nullable: true };
  return { ...(isAssignable(a, b) && isAssignable(b, a) && a.kind !== "any" ? b : ANY), nullable: isNullable };
}

const NAMES = { string: "文本", number: "数字", boolean: "是/否", null: "空值", any: "任意", array: "列表", object: "对象" } as const;
export const typeName = (t: ValueType): string => (t.kind === "array" && t.item.kind !== "any" ? `${typeName(t.item)}列表` : NAMES[t.kind]);
