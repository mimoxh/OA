import { MAX_EXPRESSION_ITEMS, MAX_EXPRESSION_STEPS, MAX_NODE_PAYLOAD_BYTES } from "../limits";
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

/**
 * 列表或对象写成 JSON 至少有多长，超过 limit 就不再往下算。
 * 先用它拦下过大的值再转成文字：map 可以让同一个对象被引用上亿次，直接转会耗尽内存。
 */
function jsonLengthAtLeast(value: unknown, limit: number): number {
  let size = 0;
  const rest = [value];
  while (rest.length && size <= limit) {
    const v = rest.pop();
    if (typeof v === "string") size += v.length + 2;
    else if (typeof v !== "object" || v === null) size += 1;
    else if (Array.isArray(v)) {
      size += v.length + 1;
      if (size <= limit) for (const x of v) rest.push(x);
    } else {
      size += 1;
      for (const [key, x] of Object.entries(v)) {
        if (!isJsonValue(x)) continue;
        size += key.length + 4;
        rest.push(x);
      }
    }
  }
  return size;
}

/** 处理文本与列表时按长度折算的步数 */
const stepsFor = (length: number) => length >> 10;

export function assertPayloadSize(value: unknown, pos: number): void {
  if (typeof value === "object" && jsonLengthAtLeast(value, MAX_NODE_PAYLOAD_BYTES) > MAX_NODE_PAYLOAD_BYTES) throw tooLarge(pos);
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

  /** 处理或产生 n 项的列表 */
  const items = (n: number, pos: number) => {
    if (n > MAX_EXPRESSION_ITEMS) throw new ExpressionError("limit", `列表超过上限（${MAX_EXPRESSION_ITEMS} 项）`, pos);
    charge(n, pos);
  };
  /** 检查列表或对象的大小，返回估算的长度 */
  const weigh = (v: unknown, pos: number): number => {
    const size = jsonLengthAtLeast(v, MAX_NODE_PAYLOAD_BYTES);
    charge(stepsFor(size), pos);
    if (size > MAX_NODE_PAYLOAD_BYTES) throw tooLarge(pos);
    return size;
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
    if (typeof l === "string" && typeof r === "string") charge(stepsFor(l.length + r.length), pos);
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
      if (typeof v === "string") charge(stepsFor(v.length), a.pos);
      if (!(v === null && spec.acceptsNull) && !paramAccepts(param, kindOf(v))) throw typeError(`${name}() 的第 ${i + 1} 个参数应为${PARAM_NAMES[param]}`, a.pos);
      return v;
    });
    const result = spec.run(values as never[], {
      charge: (n) => charge(n, pos),
      items: (n) => items(n, pos),
      weigh: (v) => void weigh(v, pos),
      fail: (message, code = "type") => {
        throw new ExpressionError(code, `${name}()：${message}`, pos);
      },
      tooLarge: () => {
        throw tooLarge(pos);
      },
    });
    return sized(typeof result === "number" ? finite(result, pos) : result, pos);
  };

  /** map / filter 的参数，只在 => 后面可用 */
  const params = new Map<string, unknown>();
  const withParam = <T>(name: string, body: (set: (value: unknown) => void) => T): T => {
    const had = params.has(name);
    const outer = params.get(name);
    try {
      return body((value) => params.set(name, value));
    } finally {
      // default() 会接住里面抛出的 missing 继续求值，出错时也要还原
      if (had) params.set(name, outer);
      else params.delete(name);
    }
  };
  const each = ({ name, list: source, param, body, pos }: Extract<Expr, { type: "each" }>): unknown[] => {
    const list = visit(source);
    if (!Array.isArray(list)) throw typeError(`${name}() 的第 1 个参数应为${PARAM_NAMES.array}`, source.pos);
    items(list.length, pos);
    return withParam(param, (set) => {
      const out: unknown[] = [];
      let size = 0;
      for (let i = 0; i < list.length; i++) {
        const item = read(list, i, source.pos);
        set(item);
        const value = visit(body);
        if (name === "map") {
          out.push(value);
          size += weigh(value, pos) + 1;
          if (size > MAX_NODE_PAYLOAD_BYTES) throw tooLarge(pos);
        } else if (typeof value !== "boolean") throw typeError("filter() 的条件应为是/否", body.pos);
        else if (value) out.push(item);
      }
      return out;
    });
  };

  const visit = (e: Expr): unknown => {
    charge(1, e.pos);
    switch (e.type) {
      case "literal":
        return e.value;
      case "ident":
        if (params.has(e.name)) return params.get(e.name);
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
      case "array":
        return e.items.map(visit);
      case "object":
        return Object.fromEntries(e.entries.map((x) => [x.key, visit(x.value)]));
      case "each":
        return each(e);
      case "call":
        return call(e.name, e.args, e.pos);
    }
  };

  const result = visit(expr);
  assertPayloadSize(result, expr.pos);
  return result;
}
