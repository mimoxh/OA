import { MAX_EXPRESSION_STEPS, MAX_NODE_PAYLOAD_BYTES } from "../limits";
import { ExpressionError, isReservedKey, type BinaryOp, type Expr } from "./ast";
import { FUNCTIONS, PARAM_NAMES, arityError, paramAccepts, paramAt } from "./functions";
import type { ValueType } from "./value-type";

/** 已执行节点的输出与所在循环的变量，都是 JSON 数据。没执行过的节点不要放进来，default() 靠缺席识别 */
export type ExpressionContext = { nodes: Readonly<Record<string, unknown>>; loops: Readonly<Record<string, unknown>> };

const kindOf = (v: unknown): Exclude<ValueType["kind"], "any"> => (v === null ? "null" : Array.isArray(v) ? "array" : (typeof v as "string" | "number" | "boolean" | "object"));
const isJsonValue = (v: unknown) => v === null || ["string", "number", "boolean", "object"].includes(typeof v);

/** 只读自有数据属性：不触发访问器，不沿原型链查找 */
function readOwn(object: object, key: string): { value: unknown } | null {
  const d = Object.getOwnPropertyDescriptor(object, key);
  return d && "value" in d && isJsonValue(d.value) ? { value: d.value } : null;
}

const tooLarge = (pos: number) => new ExpressionError("limit", `结果超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB`, pos);

export function assertPayloadSize(value: unknown, pos: number): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length > MAX_NODE_PAYLOAD_BYTES || new TextEncoder().encode(text).length > MAX_NODE_PAYLOAD_BYTES) throw tooLarge(pos);
}

/** 求值；失败抛 ExpressionError。返回值可能直接引用 context 里的对象，调用方不得修改 */
export function evaluateExpression(expr: Expr, context: ExpressionContext): unknown {
  let steps = 0;
  const charge = (n: number, pos: number) => {
    steps += n;
    if (steps > MAX_EXPRESSION_STEPS) throw new ExpressionError("limit", `计算量超过上限（${MAX_EXPRESSION_STEPS} 步）`, pos);
  };
  const typeError = (message: string, pos: number) => new ExpressionError("type", message, pos);
  const finite = (n: number, pos: number) => {
    if (!Number.isFinite(n)) throw typeError("计算结果不是有效数字（可能除以了 0）", pos);
    return n;
  };
  const bool = (v: unknown, pos: number) => {
    if (typeof v !== "boolean") throw typeError("此处需要是/否的值", pos);
    return v;
  };
  /** 中间结果也限制长度，避免反复拼接 */
  const sized = (v: unknown, pos: number) => {
    if (typeof v === "string" && v.length > MAX_NODE_PAYLOAD_BYTES) throw tooLarge(pos);
    return v;
  };

  const read = (object: unknown, key: string | number, pos: number): unknown => {
    if (typeof key === "string" && isReservedKey(key)) throw new ExpressionError("forbidden", `不允许访问「${key}」`, pos);
    const kind = kindOf(object);
    const missing = () => new ExpressionError("missing", `「${key}」没有值`, pos);
    if (kind === "null") throw missing();
    if (typeof key === "number" ? kind !== "array" : kind !== "object") throw typeError(`无法从该值读取「${key}」`, pos);
    if (typeof key === "number" && !(Number.isInteger(key) && key >= 0)) throw missing();
    const found = readOwn(object as object, String(key));
    if (!found) throw missing();
    return found.value;
  };

  const arithmetic = (op: BinaryOp, l: unknown, r: unknown, pos: number): unknown => {
    if (op === "==" || op === "!=") {
      if (l !== null && r !== null && (typeof l === "object" || typeof r === "object")) throw typeError(`列表和对象不能用「${op}」比较`, pos);
      return (l === r) === (op === "==");
    }
    if (typeof l === "string" && typeof r === "string") {
      if (op === "+") return sized(l + r, pos);
      if (op === "<") return l < r;
      if (op === "<=") return l <= r;
      if (op === ">") return l > r;
      if (op === ">=") return l >= r;
    }
    if (typeof l !== "number" || typeof r !== "number") throw typeError(`「${op}」两边的类型不能这样计算`, pos);
    switch (op) {
      case "<":
        return l < r;
      case "<=":
        return l <= r;
      case ">":
        return l > r;
      case ">=":
        return l >= r;
      case "+":
        return finite(l + r, pos);
      case "-":
        return finite(l - r, pos);
      case "*":
        return finite(l * r, pos);
      case "/":
        return finite(l / r, pos);
      default:
        return finite(l % r, pos);
    }
  };

  const call = (name: string, args: Expr[], pos: number): unknown => {
    if (name === "default") {
      if (args.length !== 2) throw typeError("default() 需要 2 个参数", pos);
      // 只接住「没有值」；类型错误、越权访问与超限照常抛出
      try {
        const value = visit(args[0]);
        if (value !== null) return value;
      } catch (e) {
        if (!(e instanceof ExpressionError) || e.code !== "missing") throw e;
      }
      return visit(args[1]);
    }
    const spec = FUNCTIONS.get(name);
    if (!spec) throw new ExpressionError("unknown_function", `不支持函数「${name}」`, pos);
    const arity = arityError(name, spec, args.length);
    if (arity) throw typeError(arity, pos);
    const values = args.map((a, i) => {
      const v = visit(a);
      const param = paramAt(spec, i);
      if (!(v === null && spec.acceptsNull) && !paramAccepts(param, kindOf(v))) throw typeError(`${name}() 的第 ${i + 1} 个参数应为${PARAM_NAMES[param]}`, a.pos);
      return v;
    });
    const result = spec.run(values as never[], {
      charge: (n) => charge(n, pos),
      fail: (message) => {
        throw typeError(`${name}()：${message}`, pos);
      },
      tooLarge: () => {
        throw tooLarge(pos);
      },
    });
    return sized(typeof result === "number" ? finite(result, pos) : result, pos);
  };

  const visit = (e: Expr): unknown => {
    charge(1, e.pos);
    switch (e.type) {
      case "literal":
        return e.value;
      case "ident":
        throw new ExpressionError("unknown_identifier", `未知的变量「${e.name}」`, e.pos);
      case "member":
        if (e.object.type === "ident" && (e.object.name === "nodes" || e.object.name === "loops")) return read(context[e.object.name], e.key, e.pos);
        return read(visit(e.object), e.key, e.pos);
      case "index": {
        const object = visit(e.object);
        const key = visit(e.index);
        if (typeof key !== "string" && typeof key !== "number") throw typeError("下标应为数字或文本", e.pos);
        return read(object, key, e.pos);
      }
      case "unary": {
        const v = visit(e.arg);
        if (e.op === "!") return !bool(v, e.pos);
        if (typeof v !== "number") throw typeError("「-」后面需要数字", e.pos);
        return -v;
      }
      case "binary":
        if (e.op === "&&") return bool(visit(e.left), e.pos) && bool(visit(e.right), e.pos);
        if (e.op === "||") return bool(visit(e.left), e.pos) || bool(visit(e.right), e.pos);
        return arithmetic(e.op, visit(e.left), visit(e.right), e.pos);
      case "ternary":
        return visit(bool(visit(e.test), e.pos) ? e.then : e.else);
      case "call":
        return call(e.name, e.args, e.pos);
    }
  };

  const result = visit(expr);
  assertPayloadSize(result, expr.pos);
  return result;
}
