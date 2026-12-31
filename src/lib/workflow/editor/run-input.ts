/** 试运行输入表单：文本框里的内容 ↔ 声明的类型 */
import type { TypeDecl } from "../core/types";

/** text / number / boolean 用对应控件；lines 每行一项；json 直接写 JSON */
export type InputControl = "text" | "number" | "boolean" | "lines" | "json";

export function inputControl(type: TypeDecl): InputControl {
  if (type.type === "string") return "text";
  if (type.type === "number" || type.type === "boolean") return type.type;
  return type.type === "array" && (type.items.type === "string" || type.items.type === "number") ? "lines" : "json";
}

/** 没填返回 value: undefined；不是「是/否」的控件都传文本框里的原文 */
export function parseInputText(type: TypeDecl, text: string): { value: unknown } | { error: string } {
  const control = inputControl(type);
  if (control === "text") return { value: text.trim() ? text : undefined };
  if (!text.trim()) return { value: undefined };
  const number = (s: string) => (s.trim() && Number.isFinite(Number(s)) ? Number(s) : null);
  if (control === "number") {
    const n = number(text);
    return n === null ? { error: "请填写数字" } : { value: n };
  }
  if (control === "boolean") return { value: text === "true" };
  if (control === "lines") {
    const lines = text.split("\n").map((s) => s.trim()).filter(Boolean);
    if (type.type === "array" && type.items.type === "string") return { value: lines };
    const numbers = lines.map(number);
    return numbers.includes(null) ? { error: "每行填写一个数字" } : { value: numbers };
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: "不是合法的 JSON" };
  }
}
