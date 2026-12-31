import type { IssueCode } from "../types";
import type { BinaryOp, Expr } from "./ast";
import { FUNCTIONS, PARAM_NAMES, arityError, paramAccepts, paramAt } from "./functions";
import { ANY, BOOLEAN, NULL, NUMBER, STRING, arrayOf, nonNull, objectOf, typeName, unify, type ValueType } from "./value-type";

export type CheckIssue = { code: IssueCode; message: string; pos: number };

/** 引用的解析结果。mayNotRun：该节点在当前位置不一定执行过 */
export type RefResult = { type: ValueType; mayNotRun: boolean } | { code: IssueCode; message: string };

/** 当前位置能看到的变量 */
export type ExpressionScope = { node: (id: string) => RefResult; loop: (id: string) => RefResult };

/** 静态检查；issues 为空时 type 才有意义。求值失败（如下标越界、any 的实际类型）仍可能在运行时发生 */
export function checkExpression(expr: Expr, scope: ExpressionScope): { type: ValueType; issues: CheckIssue[] } {
  const issues: CheckIssue[] = [];
  const report = (code: IssueCode, message: string, pos: number): ValueType => {
    issues.push({ code, message, pos });
    return ANY;
  };

  /** 作为运算数使用：不能是可空值，类型须在 kinds 内 */
  const operand = (t: ValueType, kinds: readonly ValueType["kind"][], what: string, pos: number): boolean => {
    if (t.nullable) {
      report("nullable", `${what}可能为空，请用 default() 给出备用值`, pos);
      return false;
    }
    if (t.kind === "any" || kinds.includes(t.kind)) return true;
    report("type_mismatch", `${what}的类型不能是${typeName(t)}`, pos);
    return false;
  };

  const binary = (op: BinaryOp, l: ValueType, r: ValueType, pos: number): ValueType => {
    const both = (kinds: readonly ValueType["kind"][]) => {
      const left = operand(l, kinds, `「${op}」左边`, pos);
      return operand(r, kinds, `「${op}」右边`, pos) && left;
    };
    if (op === "&&" || op === "||") return both(["boolean"]), BOOLEAN;
    if (op === "==" || op === "!=") {
      if (l.kind === "null" || r.kind === "null") return BOOLEAN;
      for (const t of [l, r]) if (t.kind === "array" || t.kind === "object") return report("type_mismatch", `${typeName(t)}不能用「${op}」比较`, pos), BOOLEAN;
      if (l.kind !== "any" && r.kind !== "any" && l.kind !== r.kind) report("type_mismatch", `${typeName(l)}与${typeName(r)}不能用「${op}」比较`, pos);
      return BOOLEAN;
    }
    const isText = op === "+" || op.startsWith("<") || op.startsWith(">");
    if (!both(isText ? ["number", "string"] : ["number"])) return op === "+" ? ANY : isText ? BOOLEAN : NUMBER;
    const known = l.kind === "any" ? r : l;
    if (l.kind !== "any" && r.kind !== "any" && l.kind !== r.kind) report("type_mismatch", `「${op}」两边类型不同（${typeName(l)}与${typeName(r)}），可用 str() 或 num() 转换`, pos);
    return op === "+" ? known : isText ? BOOLEAN : NUMBER;
  };

  const member = (object: ValueType, key: string, pos: number): ValueType => {
    if (!operand(object, ["object"], `读取「${key}」的对象`, pos) || object.kind !== "object") return ANY;
    return object.fields.get(key) ?? report("unknown_field", `字段「${key}」不存在`, pos);
  };

  /** map / filter 的参数，只在 => 后面可用 */
  const params = new Map<string, ValueType>();
  const withParam = (name: string, type: ValueType, body: () => ValueType): ValueType => {
    const outer = params.get(name);
    params.set(name, type);
    const result = body();
    if (outer) params.set(name, outer);
    else params.delete(name);
    return result;
  };

  /** guarded：处于 default() 的第一个参数内，允许引用不一定执行过的节点 */
  const visit = (e: Expr, guarded: boolean): ValueType => {
    switch (e.type) {
      case "literal":
        return e.value === null ? NULL : typeof e.value === "string" ? STRING : typeof e.value === "number" ? NUMBER : BOOLEAN;
      case "ident":
        return params.get(e.name) ?? report("unknown_identifier", e.name === "nodes" || e.name === "loops" ? `「${e.name}」后面要写明节点，如 ${e.name}.节点id` : `未知的变量「${e.name}」，只能使用 nodes 与 loops`, e.pos);
      case "member": {
        if (e.object.type !== "ident" || (e.object.name !== "nodes" && e.object.name !== "loops")) return member(visit(e.object, guarded), e.key, e.pos);
        const ref = e.object.name === "nodes" ? scope.node(e.key) : scope.loop(e.key);
        if ("code" in ref) return report(ref.code, ref.message, e.pos);
        if (ref.mayNotRun && !guarded) report("needs_default", `节点「${e.key}」在另一条件分支上，不一定执行过，请用 default() 给出备用值`, e.pos);
        return ref.type;
      }
      case "index": {
        const object = visit(e.object, guarded);
        // nodes[...] 已在 visit 里报错，不再重复检查下标
        if (e.object.type === "ident" && !params.has(e.object.name)) return ANY;
        const index = visit(e.index, guarded);
        if (!operand(object, ["array", "object"], "用 [ ] 读取的值", e.pos)) return ANY;
        operand(index, object.kind === "array" ? ["number"] : object.kind === "object" ? ["string"] : ["number", "string"], "下标", e.pos);
        return object.kind === "array" ? object.item : ANY;
      }
      case "unary": {
        const arg = visit(e.arg, guarded);
        operand(arg, [e.op === "!" ? "boolean" : "number"], `「${e.op}」后面的值`, e.pos);
        return e.op === "!" ? BOOLEAN : NUMBER;
      }
      case "binary":
        return binary(e.op, visit(e.left, guarded), visit(e.right, guarded), e.pos);
      case "ternary":
        operand(visit(e.test, guarded), ["boolean"], "「?」前面的条件", e.pos);
        return unify(visit(e.then, guarded), visit(e.else, guarded));
      case "array":
        return arrayOf(e.items.length ? e.items.map((x) => visit(x, guarded)).reduce(unify) : ANY);
      case "object":
        return objectOf(e.entries.map((x) => [x.key, visit(x.value, guarded)] as const));
      case "each": {
        const list = visit(e.list, guarded);
        operand(list, ["array"], `${e.name}() 的第 1 个参数`, e.list.pos);
        const item = list.kind === "array" ? list.item : ANY;
        const body = withParam(e.param, item, () => visit(e.body, guarded));
        if (e.name === "map") return arrayOf(body);
        operand(body, ["boolean"], "filter() 的条件", e.body.pos);
        return arrayOf(item);
      }
      case "call": {
        if (e.name === "default") {
          if (e.args.length !== 2) return report("type_mismatch", "default() 需要 2 个参数", e.pos);
          const value = visit(e.args[0], true);
          const fallback = visit(e.args[1], guarded);
          return value.kind === "null" ? fallback : { ...unify(nonNull(value), nonNull(fallback)), nullable: fallback.nullable };
        }
        const args = e.args.map((a) => visit(a, guarded));
        const spec = FUNCTIONS.get(e.name);
        if (!spec) return report("unknown_function", `不支持函数「${e.name}」`, e.pos);
        const arity = arityError(e.name, spec, args.length);
        if (arity) return report("type_mismatch", arity, e.pos);
        args.forEach((t, i) => {
          const what = `${e.name}() 的第 ${i + 1} 个参数`;
          const param = paramAt(spec, i);
          if (t.nullable && spec.acceptsNull) return;
          if (t.nullable) report("nullable", `${what}可能为空，请用 default() 给出备用值`, e.args[i].pos);
          else if (t.kind !== "any" && !paramAccepts(param, t.kind)) report("type_mismatch", `${what}应为${PARAM_NAMES[param]}，不能是${typeName(t)}`, e.args[i].pos);
        });
        return typeof spec.returns === "function" ? spec.returns(args) : spec.returns;
      }
    }
  };

  return { type: visit(expr, false), issues };
}
