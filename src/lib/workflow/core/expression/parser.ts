import { MAX_EXPRESSION_DEPTH } from "../limits";
import { ExpressionError, isReservedKey, type BinaryOp, type Expr } from "./ast";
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
      return accept("(") ? { type: "call", name: t.value, args: nested(callArgs), pos: t.pos } : { type: "ident", name: t.value, pos: t.pos };
    }
    if (!accept("(")) throw unexpected("值");
    const inner = nested(ternary);
    expect(")");
    return inner;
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
