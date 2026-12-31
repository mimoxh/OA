/** 不允许作为字段名或下标读取的键 */
const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
export const isReservedKey = (key: string) => RESERVED_KEYS.has(key);

export type ExpressionErrorCode = "syntax" | "limit" | "forbidden" | "unknown_identifier" | "unknown_function" | "missing" | "type";

export class ExpressionError extends Error {
  constructor(
    readonly code: ExpressionErrorCode,
    message: string,
    /** 源文本中的字符位置，从 0 起 */
    readonly pos: number,
  ) {
    super(message);
    this.name = "ExpressionError";
  }
}

export type BinaryOp = "||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*" | "/" | "%";

export const EACH_NAMES = ["map", "filter"] as const;
export type EachName = (typeof EACH_NAMES)[number];

export type Expr = { pos: number } & (
  | { type: "literal"; value: string | number | boolean | null }
  /** 顶层变量，只有 nodes 与 loops 有意义 */
  | { type: "ident"; name: string }
  /** a.b 或 a["b"] */
  | { type: "member"; object: Expr; key: string }
  | { type: "index"; object: Expr; index: Expr }
  | { type: "call"; name: string; args: Expr[] }
  /** map / filter(list, param => body)；param 只在 body 里可用，没有别的写法能产生函数 */
  | { type: "each"; name: EachName; list: Expr; param: string; body: Expr }
  | { type: "array"; items: Expr[] }
  | { type: "object"; entries: { key: string; value: Expr }[] }
  | { type: "unary"; op: "!" | "-"; arg: Expr }
  | { type: "binary"; op: BinaryOp; left: Expr; right: Expr }
  | { type: "ternary"; test: Expr; then: Expr; else: Expr }
);

/** 直接的子表达式 */
export function childrenOf(e: Expr): readonly Expr[] {
  switch (e.type) {
    case "literal":
    case "ident":
      return [];
    case "member":
      return [e.object];
    case "index":
      return [e.object, e.index];
    case "call":
      return e.args;
    case "each":
      return [e.list, e.body];
    case "array":
      return e.items;
    case "object":
      return e.entries.map((x) => x.value);
    case "unary":
      return [e.arg];
    case "binary":
      return [e.left, e.right];
    case "ternary":
      return [e.test, e.then, e.else];
  }
}
