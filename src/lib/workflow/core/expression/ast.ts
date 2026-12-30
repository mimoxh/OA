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

export type Expr = { pos: number } & (
  | { type: "literal"; value: string | number | boolean | null }
  /** 顶层变量，只有 nodes 与 loops 有意义 */
  | { type: "ident"; name: string }
  /** a.b 或 a["b"] */
  | { type: "member"; object: Expr; key: string }
  | { type: "index"; object: Expr; index: Expr }
  | { type: "call"; name: string; args: Expr[] }
  | { type: "unary"; op: "!" | "-"; arg: Expr }
  | { type: "binary"; op: BinaryOp; left: Expr; right: Expr }
  | { type: "ternary"; test: Expr; then: Expr; else: Expr }
);
