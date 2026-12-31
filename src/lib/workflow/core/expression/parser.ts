import { MAX_EXPRESSION_DEPTH } from "../limits";
import { EACH_NAMES, ExpressionError, isReservedKey, type BinaryOp, type EachName, type Expr } from "./ast";
import { tokenize } from "./lexer";

/** 二元运算符，优先级从低到高，同级左结合 */
const LEVELS: readonly (readonly BinaryOp[])[] = [["||"], ["&&"], ["==", "!="], ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"]];
const KEYWORDS: ReadonlyMap<string, boolean | null> = new Map([["true", true], ["false", false], ["null", null]]);

export function parseExpression(src: string): Expr {
  const tokens = tokenize(src);
  let at = 0;
  let depth = 0;

  const isOp = (op: string) => tokens[at].kind === "op" && tokens[at].value === op;
  const accept = (op: string) => isOp(op) && ++at > 0;
  const unexpected = (want: string) => {
    const t = tokens[at];
    if (isOp("=>")) return new ExpressionError("syntax", "「=>」只能写在 map() 与 filter() 里，如 map(列表, x => x.字段)", t.pos);
    return new ExpressionError("syntax", t.kind === "eof" ? `表达式不完整，缺少${want}` : `此处应为${want}`, t.pos);
  };
  const expect = (op: string) => {
    if (!accept(op)) throw unexpected(`「${op}」`);
  };
  /** 每进入一层嵌套计一次；同级的长算式不计 */
  const nested = <T>(fn: () => T): T => {
    if (++depth > MAX_EXPRESSION_DEPTH) throw new ExpressionError("limit", `表达式嵌套不能超过 ${MAX_EXPRESSION_DEPTH} 层`, tokens[at].pos);
    const result = fn();
    depth--;
    return result;
  };

  const ternary = (): Expr => {
    const test = binary(0);
    const { pos } = tokens[at];
    if (!accept("?")) return test;
    return nested(() => {
      const then = ternary();
      expect(":");
      return { type: "ternary", test, then, else: ternary(), pos };
    });
  };

  const binary = (level: number): Expr => {
    if (level === LEVELS.length) return unary();
    let left = binary(level + 1);
    for (;;) {
      const op = LEVELS[level].find(isOp);
      if (!op) return left;
      const { pos } = tokens[at++];
      left = { type: "binary", op, left, right: binary(level + 1), pos };
    }
  };

  const unary = (): Expr => {
    const { pos } = tokens[at];
    const op = accept("!") ? "!" : accept("-") ? "-" : null;
    return op ? nested(() => ({ type: "unary", op, arg: unary(), pos })) : postfix(primary());
  };

  const member = (object: Expr, key: string, pos: number): Expr => {
    if (isReservedKey(key)) throw new ExpressionError("forbidden", `不允许访问「${key}」`, pos);
    return { type: "member", object, key, pos };
  };

  const postfix = (expr: Expr): Expr => {
    for (;;) {
      if (accept(".")) {
        const t = tokens[at];
        if (t.kind !== "ident") throw unexpected("字段名");
        at++;
        expr = member(expr, t.value, t.pos);
      } else if (accept("[")) {
        const index = nested(ternary);
        expect("]");
        expr = index.type === "literal" && typeof index.value === "string" ? member(expr, index.value, index.pos) : { type: "index", object: expr, index, pos: index.pos };
      } else return expr;
    }
  };

  const primary = (): Expr => {
    const t = tokens[at];
    if (t.kind === "number" || t.kind === "string") {
      at++;
      return { type: "literal", value: t.value, pos: t.pos };
    }
    if (t.kind === "ident") {
      at++;
      const keyword = KEYWORDS.get(t.value);
      if (keyword !== undefined) return { type: "literal", value: keyword, pos: t.pos };
      const each = EACH_NAMES.find((n) => n === t.value);
      if (each && accept("(")) return nested(() => eachCall(each, t.pos));
      return accept("(") ? { type: "call", name: t.value, args: nested(callArgs), pos: t.pos } : { type: "ident", name: t.value, pos: t.pos };
    }
    if (accept("[")) return { type: "array", items: nested(items), pos: t.pos };
    if (accept("{")) return { type: "object", entries: nested(entries), pos: t.pos };
    if (!accept("(")) throw unexpected("值");
    const inner = nested(ternary);
    expect(")");
    return inner;
  };

  const eachCall = (name: EachName, pos: number): Expr => {
    const list = ternary();
    expect(",");
    const p = tokens[at];
    if (p.kind !== "ident" || tokens[at + 1].value !== "=>" || tokens[at + 1].kind !== "op") throw unexpected(`「x => 表达式」这样的写法，如 ${name}(列表, x => x.字段)`);
    if (isReservedKey(p.value)) throw new ExpressionError("forbidden", `不允许使用「${p.value}」`, p.pos);
    if (p.value === "nodes" || p.value === "loops" || KEYWORDS.has(p.value)) throw new ExpressionError("syntax", `「${p.value}」不能用作参数名`, p.pos);
    at += 2;
    const body = ternary();
    expect(")");
    return { type: "each", name, list, param: p.value, body, pos };
  };

  const items = (): Expr[] => {
    if (accept("]")) return [];
    const list = [ternary()];
    while (accept(",")) list.push(ternary());
    expect("]");
    return list;
  };

  const entries = (): { key: string; value: Expr }[] => {
    const list: { key: string; value: Expr }[] = [];
    if (accept("}")) return list;
    do {
      const t = tokens[at];
      if (t.kind !== "ident" && t.kind !== "string") throw unexpected("字段名");
      if (isReservedKey(t.value)) throw new ExpressionError("forbidden", `不允许使用字段名「${t.value}」`, t.pos);
      if (list.some((x) => x.key === t.value)) throw new ExpressionError("syntax", `字段「${t.value}」重复`, t.pos);
      at++;
      expect(":");
      list.push({ key: t.value, value: ternary() });
    } while (accept(","));
    expect("}");
    return list;
  };

  const callArgs = (): Expr[] => {
    if (accept(")")) return [];
    const args = [ternary()];
    while (accept(",")) args.push(ternary());
    expect(")");
    return args;
  };

  const expr = ternary();
  if (tokens[at].kind !== "eof") throw unexpected("运算符或表达式结尾");
  return expr;
}
