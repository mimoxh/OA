/** 按声明的类型检查节点数据，不做类型转换 */
import { REJECTED_KEY } from "../../core/exits";
import { evaluateExpression, parseExpression, type ExpressionContext } from "../../core/expression";
import { typeName, typeOfDecl } from "../../core/expression/value-type";
import type { TypeDecl } from "../../core/types";
import { NodeError, type NodeResult } from "../engine";

export type FieldDecl = { key: string; type: TypeDecl };

export const done = (output: unknown): NodeResult => ({ status: "done", output });
/** 未通过：节点有结果，但走「未通过」出口 */
export const rejected = (output: Record<string, unknown>): NodeResult => done({ ...output, [REJECTED_KEY]: true });

export const evaluate = (source: string, scope: ExpressionContext) => evaluateExpression(parseExpression(source), scope);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 返回只含已声明字段的值；不符合的地方写进 problems */
export function conform(value: unknown, type: TypeDecl, path: string, problems: string[]): unknown {
  if (type.type === "any") return value;
  if (type.type === "array" && Array.isArray(value)) return value.map((v, i) => conform(v, type.items, `${path}[${i}]`, problems));
  if (type.type === "object" && isRecord(value)) return conformFields(value, type.fields, problems, `${path}.`);
  if (typeof value === type.type) return value;
  problems.push(`${path} 应为${typeName(typeOfDecl(type))}`);
  return value;
}

export function conformFields(value: Record<string, unknown>, fields: readonly FieldDecl[], problems: string[], prefix = ""): Record<string, unknown> {
  return Object.fromEntries(
    fields.map(({ key, type }) => {
      const path = prefix + key;
      if (!Object.hasOwn(value, key)) {
        problems.push(`缺少 ${path}`);
        return [key, null];
      }
      return [key, conform(value[key], type, path, problems)];
    }),
  );
}

/** 求出一组「名称 + 表达式」 */
export const evaluateArgs = (args: readonly { key: string; value: string }[], scope: ExpressionContext): Record<string, unknown> => Object.fromEntries(args.map((a) => [a.key, evaluate(a.value, scope)]));

export { NodeError, isRecord };
