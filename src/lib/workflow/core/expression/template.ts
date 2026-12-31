import { MAX_NODE_PAYLOAD_BYTES } from "../limits";
import { ExpressionError, type Expr } from "./ast";
import { assertPayloadSize, evaluateExpression, type ExpressionContext } from "./evaluate";
import { parseExpression } from "./parser";

/** offset：表达式在模板中的起始位置，用来把表达式内的位置换算成模板内的位置 */
export type TemplatePart = { type: "text"; text: string } | { type: "expr"; expr: Expr; offset: number };

/** 把表达式错误的位置换算到整段模板 */
function shifted<T>(offset: number, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw e instanceof ExpressionError ? new ExpressionError(e.code, e.message, e.pos + offset) : e;
  }
}

/** 从 from 起找结束的 }}，跳过引号内的内容与成对的花括号；找不到为 -1 */
export function findClose(src: string, from: number): number {
  let quote = "";
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}" && depth) depth--;
    else if (ch === "}" && src[i + 1] === "}") return i;
  }
  return -1;
}

/** 解析「文字 {{ 表达式 }} 文字」 */
export function parseTemplate(src: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let at = 0;
  for (;;) {
    const open = src.indexOf("{{", at);
    const text = src.slice(at, open === -1 ? undefined : open);
    if (text) parts.push({ type: "text", text });
    if (open === -1) return parts;
    const offset = open + 2;
    const close = findClose(src, offset);
    if (close === -1) throw new ExpressionError("syntax", "「{{」没有对应的「}}」", open);
    parts.push({ type: "expr", expr: shifted(offset, () => parseExpression(src.slice(offset, close))), offset });
    at = close + 2;
  }
}

/** 空值渲染为空串，列表和对象渲染为 JSON */
export function renderTemplate(parts: readonly TemplatePart[], context: ExpressionContext): string {
  let out = "";
  for (const part of parts) {
    if (part.type === "text") out += part.text;
    else {
      const value = shifted(part.offset, () => evaluateExpression(part.expr, context));
      out += value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    }
    if (out.length > MAX_NODE_PAYLOAD_BYTES) break;
  }
  assertPayloadSize(out, 0);
  return out;
}
