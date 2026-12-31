import { isReservedKey } from "./ast";

/** 列表与对象最多嵌套的层数 */
const MAX_JSON_DEPTH = 64;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WORDS: ReadonlyMap<string, [word: string, value: boolean | null]> = new Map([["t", ["true", true]], ["f", ["false", false]], ["n", ["null", null]]]);

export type JsonProblem = "syntax" | "limit" | "forbidden";

/**
 * 按 JSON 标准解析。不用 JSON.parse：它的报错不一定带位置，文字也随引擎变化。
 * onValue 每遇到一个值调用一次，onItem 在列表每增加一项后调用，用来限制用量；fail 的 message 已写明行列。
 */
export function parseJsonText(src: string, onValue: () => void, onItem: (count: number) => void, fail: (problem: JsonProblem, message: string) => never): unknown {
  let i = 0;
  const failAt = (message: string, pos = i, problem: JsonProblem = "syntax"): never => {
    const before = src.slice(0, pos).split("\n");
    return fail(problem, `第 ${before.length} 行第 ${before[before.length - 1].length + 1} 个字符：${message}`);
  };
  const skip = () => {
    while (src[i] === " " || src[i] === "\n" || src[i] === "\r" || src[i] === "\t") i++;
  };
  const expected = (what: string) => failAt(i >= src.length ? `内容不完整，缺少${what}` : `此处应为${what}`);
  /** 跳过空白；下一个字符是 ch 就越过它 */
  const accept = (ch: string) => {
    skip();
    if (src[i] !== ch) return false;
    i++;
    return true;
  };

  const string = (): string => {
    const from = i++;
    for (; src[i] !== '"'; i++) {
      if (i >= src.length) return failAt("文本缺少结尾的引号");
      if (src[i] < " ") return failAt("文本里的换行等控制字符要转义");
      if (src[i] !== "\\") continue;
      i++;
      if (src[i] === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 1, i + 5))) i += 4;
      else if (i >= src.length || !'"\\/bfnrt'.includes(src[i])) return failAt("不支持的转义字符");
    }
    return JSON.parse(src.slice(from, ++i)) as string;
  };

  const value = (depth: number): unknown => {
    skip();
    onValue();
    const pos = i;
    const ch = src[i];
    if (ch === '"') return string();
    if (ch === "[" || ch === "{") {
      if (depth >= MAX_JSON_DEPTH) return failAt(`嵌套不能超过 ${MAX_JSON_DEPTH} 层`, pos, "limit");
      i++;
      return ch === "[" ? list(depth + 1) : object(depth + 1);
    }
    const word = WORDS.get(ch);
    if (word && src.startsWith(word[0], i)) {
      i += word[0].length;
      return word[1];
    }
    NUMBER.lastIndex = i;
    const digits = NUMBER.exec(src)?.[0];
    if (!digits) return expected("值");
    i += digits.length;
    const n = Number(digits);
    return Number.isFinite(n) ? n : failAt("数字过大", pos);
  };
  const list = (depth: number): unknown[] => {
    const out: unknown[] = [];
    if (accept("]")) return out;
    do {
      out.push(value(depth));
      onItem(out.length);
    } while (accept(","));
    return accept("]") ? out : expected("「,」或「]」");
  };
  const object = (depth: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (accept("}")) return out;
    do {
      skip();
      const pos = i;
      if (src[i] !== '"') return expected("加双引号的字段名");
      const key = string();
      if (isReservedKey(key)) return failAt(`不允许使用字段名「${key}」`, pos, "forbidden");
      if (!accept(":")) return expected("「:」");
      out[key] = value(depth);
    } while (accept(","));
    return accept("}") ? out : expected("「,」或「}」");
  };

  const result = value(0);
  skip();
  return i < src.length ? failAt("JSON 已经结束，后面还有多余的内容") : result;
}
