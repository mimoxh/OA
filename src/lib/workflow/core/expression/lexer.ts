import { MAX_EXPRESSION_LENGTH } from "../limits";
import { ExpressionError } from "./ast";

export type Token = { pos: number } & ({ kind: "number"; value: number } | { kind: "string"; value: string } | { kind: "ident"; value: string } | { kind: "op"; value: string } | { kind: "eof"; value: "" });

const OPERATORS = ["||", "&&", "==", "!=", "<=", ">=", "=>", "<", ">", "+", "-", "*", "/", "%", "!", "?", ":", "(", ")", "[", "]", "{", "}", ",", "."];
const ESCAPES: ReadonlyMap<string, string> = new Map([["n", "\n"], ["r", "\r"], ["t", "\t"], ["\\", "\\"], ['"', '"'], ["'", "'"], ["/", "/"]]);

export function tokenize(src: string): Token[] {
  if (src.length > MAX_EXPRESSION_LENGTH) throw new ExpressionError("limit", `表达式不能超过 ${MAX_EXPRESSION_LENGTH} 个字符`, MAX_EXPRESSION_LENGTH);
  const tokens: Token[] = [];
  let i = 0;
  /** 从 i 起匹配 re（带 y 标志），匹配到则前进 */
  const take = (re: RegExp) => {
    re.lastIndex = i;
    const m = re.exec(src)?.[0] ?? null;
    if (m) i += m.length;
    return m;
  };

  const readString = (): Token => {
    const pos = i;
    const quote = src[i++];
    let value = "";
    for (;;) {
      if (i >= src.length) throw new ExpressionError("syntax", "字符串缺少结尾的引号", pos);
      const ch = src[i++];
      if (ch === quote) return { kind: "string", value, pos };
      if (ch !== "\\") {
        value += ch;
        continue;
      }
      if (src[i] === "u") {
        i++;
        const hex = take(/[0-9a-fA-F]{4}/y);
        if (!hex) throw new ExpressionError("syntax", "\\u 后面应是 4 位十六进制数字", i);
        value += String.fromCharCode(parseInt(hex, 16));
        continue;
      }
      const escaped = ESCAPES.get(src[i] ?? "");
      if (escaped === undefined) throw new ExpressionError("syntax", "不支持的转义字符", i - 1);
      value += escaped;
      i++;
    }
  };

  while (take(/\s+/y), i < src.length) {
    const pos = i;
    if (src[i] === '"' || src[i] === "'") {
      tokens.push(readString());
      continue;
    }
    const number = take(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y);
    if (number) {
      const value = Number(number);
      if (!Number.isFinite(value)) throw new ExpressionError("syntax", "数字过大", pos);
      if (/[.\p{L}_]/u.test(src[i] ?? "")) throw new ExpressionError("syntax", "数字格式不正确", i);
      tokens.push({ kind: "number", value, pos });
      continue;
    }
    const ident = take(/[\p{L}_][\p{L}\p{N}_]*/uy);
    if (ident) {
      tokens.push({ kind: "ident", value: ident, pos });
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExpressionError("syntax", src[i] === "=" ? "判断相等请用 ==" : `无法识别的字符「${src[i]}」`, pos);
    tokens.push({ kind: "op", value: op, pos });
    i += op.length;
  }
  tokens.push({ kind: "eof", value: "", pos: src.length });
  return tokens;
}
