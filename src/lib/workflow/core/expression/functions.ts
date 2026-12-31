import { MAX_EXPRESSION_ITEMS, MAX_NODE_PAYLOAD_BYTES } from "../limits";
import type { EachName, ExpressionErrorCode } from "./ast";
import { DEFAULT_DATE_FORMAT, DEFAULT_TIME_ZONE, formatDate, isTimeZone, parseDate } from "./date";
import { parseJsonText } from "./json";
import { ANY, BOOLEAN, NUMBER, STRING, arrayOf, type ValueType } from "./value-type";

/** 参数类型：scalar 为文本 / 数字 / 是否，list 为文本或列表，moment 为日期文本或毫秒时间戳 */
export type ParamKind = "string" | "number" | "array" | "scalar" | "list" | "moment" | "any";

export const PARAM_NAMES: Record<ParamKind, string> = { string: "文本", number: "数字", array: "列表", scalar: "文本、数字或是/否", list: "文本或列表", moment: "日期文本或毫秒时间戳", any: "任意值" };

export const paramAccepts = (param: ParamKind, kind: ValueType["kind"]): boolean =>
  param === "any" ||
  param === kind ||
  (param === "scalar" && (kind === "string" || kind === "number" || kind === "boolean")) ||
  (param === "list" && (kind === "string" || kind === "array")) ||
  (param === "moment" && (kind === "string" || kind === "number"));

/** 函数内可用的资源控制 */
export type CallTools = {
  charge: (steps: number) => void;
  /** 处理或产生 n 项的列表：检查项数并计步 */
  items: (n: number) => void;
  /** 转成文字之前检查列表或对象的大小 */
  weigh: (value: unknown) => void;
  /** 参数不合要求 */
  fail: (message: string, code?: ExpressionErrorCode) => never;
  tooLarge: () => never;
};

export type FunctionSpec = {
  /** 写法与说明，直接列给生成流程的模型看 */
  usage: string;
  params: readonly ParamKind[];
  /** 必填参数个数，默认全部必填 */
  min?: number;
  /** 最后一个参数可重复 */
  rest?: boolean;
  /** 参数允许为 null */
  acceptsNull?: boolean;
  returns: ValueType | ((args: readonly ValueType[]) => ValueType);
  // 参数已按 params 检查过类型
  run: (args: readonly never[], tools: CallTools) => unknown;
};

const define = <A extends readonly unknown[]>(spec: Omit<FunctionSpec, "run"> & { run: (args: A, tools: CallTools) => unknown }) => spec as unknown as FunctionSpec;

/** 十进制舍入，五入时远离零；用指数移位避免 1.005 * 100 的浮点误差 */
function roundTo(n: number, digits: number): number {
  const shift = (x: number, by: number) => {
    const [mantissa, exponent = "0"] = String(x).split("e");
    return Number(`${mantissa}e${Number(exponent) + by}`);
  };
  return Math.sign(n) * shift(Math.round(shift(Math.abs(n), digits)), -digits);
}

const text = (v: unknown) => (v === null ? "" : String(v));

/** 参数要延迟求值的函数，在检查器与求值器里单独处理 */
export const SPECIAL_FUNCTIONS: ReadonlyMap<string, { usage: string }> = new Map<"default" | EachName, { usage: string }>([
  ["default", { usage: "default(值, 备用值)：没有值或为空时取备用值" }],
  ["map", { usage: "map(列表, x => 表达式)：逐项换算成新列表，如 map(nodes.a.items, x => { name: x.title })" }],
  ["filter", { usage: "filter(列表, x => 条件)：留下条件成立的项" }],
]);

/** 其余的白名单函数 */
export const FUNCTIONS: ReadonlyMap<string, FunctionSpec> = new Map([
  ["len", define<[string | unknown[]]>({ usage: "len(文本或列表)：字数或项数", params: ["list"], returns: NUMBER, run: ([v]) => v.length })],
  ["str", define<[unknown]>({ usage: "str(值)：转成文本，空值为空文本", params: ["scalar"], acceptsNull: true, returns: STRING, run: ([v]) => text(v) })],
  [
    "num",
    define<[string | number | boolean]>({
      usage: "num(值)：转成数字",
      params: ["scalar"],
      returns: NUMBER,
      run: ([v], { fail }) => {
        const n = typeof v === "string" && !v.trim() ? NaN : Number(v);
        return Number.isFinite(n) ? n : fail("无法转换为数字");
      },
    }),
  ],
  // json 的入参可能很大，但不超过单个节点的输出上限；结果大小由求值器检查
  ["json", define<[unknown]>({ usage: "json(值)：转成 JSON 文本", params: ["any"], acceptsNull: true, returns: STRING, run: ([v], { weigh }) => (weigh(v), JSON.stringify(v)) })],
  ["lower", define<[string]>({ usage: "lower(文本)：转小写", params: ["string"], returns: STRING, run: ([s]) => s.toLowerCase() })],
  ["upper", define<[string]>({ usage: "upper(文本)：转大写", params: ["string"], returns: STRING, run: ([s]) => s.toUpperCase() })],
  ["trim", define<[string]>({ usage: "trim(文本)：去掉首尾空白", params: ["string"], returns: STRING, run: ([s]) => s.trim() })],
  ["startsWith", define<[string, string]>({ usage: "startsWith(文本, 开头)：是否以它开头", params: ["string", "string"], returns: BOOLEAN, run: ([s, p]) => s.startsWith(p) })],
  ["endsWith", define<[string, string]>({ usage: "endsWith(文本, 结尾)：是否以它结尾", params: ["string", "string"], returns: BOOLEAN, run: ([s, p]) => s.endsWith(p) })],
  [
    "contains",
    define<[string | unknown[], unknown]>({
      usage: "contains(文本或列表, 值)：是否包含",
      params: ["list", "scalar"],
      returns: BOOLEAN,
      run: ([list, v], { items, fail }) => {
        if (typeof list === "string") return typeof v === "string" ? list.includes(v) : fail("在文本中查找时，第 2 个参数应为文本");
        items(list.length);
        return list.includes(v);
      },
    }),
  ],
  [
    "join",
    define<[unknown[], string]>({
      usage: "join(列表, 分隔符)：拼成文本",
      params: ["array", "string"],
      returns: STRING,
      run: ([list, sep], { items, fail, tooLarge }) => {
        items(list.length);
        let out = "";
        list.forEach((v, i) => {
          if (typeof v === "object" && v !== null) fail("只能拼接由文本、数字或是/否组成的列表");
          out += (i ? sep : "") + text(v);
          if (out.length > MAX_NODE_PAYLOAD_BYTES) tooLarge();
        });
        return out;
      },
    }),
  ],
  [
    "slice",
    define<[string | unknown[], number, number?]>({
      usage: "slice(文本或列表, 起, 止?)：截取一段，从 0 数，不含止，负数从末尾数",
      params: ["list", "number", "number"],
      min: 2,
      returns: ([list]) => list ?? ANY,
      run: ([list, from, to], { items }) => {
        items(typeof list === "string" ? 1 : list.length);
        return list.slice(from, to);
      },
    }),
  ],
  [
    "round",
    define<[number, number?]>({
      usage: "round(数字, 小数位数?)：四舍五入",
      params: ["number", "number"],
      min: 1,
      returns: NUMBER,
      run: ([n, digits = 0], { fail }) => (Number.isInteger(digits) && digits >= 0 && digits <= 10 ? roundTo(n, digits) : fail("小数位数应为 0 到 10 的整数")),
    }),
  ],
  ["floor", define<[number]>({ usage: "floor(数字)：向下取整", params: ["number"], returns: NUMBER, run: ([n]) => Math.floor(n) })],
  ["ceil", define<[number]>({ usage: "ceil(数字)：向上取整", params: ["number"], returns: NUMBER, run: ([n]) => Math.ceil(n) })],
  ["abs", define<[number]>({ usage: "abs(数字)：绝对值", params: ["number"], returns: NUMBER, run: ([n]) => Math.abs(n) })],
  ["min", define<number[]>({ usage: "min(数字, ...)：最小的一个", params: ["number"], rest: true, returns: NUMBER, run: (ns) => Math.min(...ns) })],
  ["max", define<number[]>({ usage: "max(数字, ...)：最大的一个", params: ["number"], rest: true, returns: NUMBER, run: (ns) => Math.max(...ns) })],
  [
    "split",
    define<[string, string]>({
      usage: "split(文本, 分隔符)：拆成文本列表",
      params: ["string", "string"],
      returns: arrayOf(STRING),
      run: ([s, sep], { items, fail }) => {
        if (!sep) fail("分隔符不能为空");
        // 多取一项就能知道超没超，不必拆完
        const parts = s.split(sep, MAX_EXPRESSION_ITEMS + 1);
        items(parts.length);
        return parts;
      },
    }),
  ],
  [
    "replace",
    define<[string, string, string]>({
      usage: "replace(文本, 查找, 替换成)：替换全部，按原文匹配，不支持正则",
      params: ["string", "string", "string"],
      returns: STRING,
      run: ([s, from, to], { fail, tooLarge }) => {
        if (!from) fail("要查找的文本不能为空");
        const parts = s.split(from);
        if (s.length + (parts.length - 1) * (to.length - from.length) > MAX_NODE_PAYLOAD_BYTES) tooLarge();
        return parts.join(to);
      },
    }),
  ],
  [
    "date",
    define<[string | number, string?, string?]>({
      usage: `date(日期文本或毫秒时间戳, 格式?, 时区?)：转成日期文本。格式默认 "${DEFAULT_DATE_FORMAT}"，可用 YYYY MM M DD D HH H mm m ss s；时区默认 "${DEFAULT_TIME_ZONE}"，没写时区的日期文本也按它理解`,
      params: ["moment", "string", "string"],
      min: 1,
      returns: STRING,
      run: ([value, format = DEFAULT_DATE_FORMAT, zone = DEFAULT_TIME_ZONE], { fail }) => {
        const ms = parseDate(value);
        if (ms === null) return fail("认不出这个日期，应为毫秒时间戳，或 2026-05-01、2026-05-01 09:30、2026-05-01T09:30:00+08:00 这样的文本");
        if (!isTimeZone(zone)) return fail(`没有时区「${zone.slice(0, 50)}」，应为 Asia/Shanghai 这样的名称`);
        const out = formatDate(ms, format, zone);
        return "text" in out ? out.text : fail(`格式里不能用字母「${out.unknown}」，可用 YYYY MM M DD D HH H mm m ss s`);
      },
    }),
  ],
  [
    "parseJson",
    define<[string]>({
      usage: "parseJson(文本)：把 JSON 文本解析成值，类型为 any",
      params: ["string"],
      returns: ANY,
      run: ([s], { charge, items, fail }) =>
        parseJsonText(
          s,
          () => charge(1),
          // 项数由 onValue 计步，这里只在超出时报错
          (count) => count > MAX_EXPRESSION_ITEMS && items(count),
          (problem, message) => fail(message, problem === "syntax" ? "type" : problem),
        ),
    }),
  ],
]);

/** 参数个数不对时的说明，正确为 null */
export function arityError(name: string, spec: FunctionSpec, count: number): string | null {
  const min = spec.min ?? spec.params.length;
  const max = spec.rest ? Infinity : spec.params.length;
  if (count >= min && count <= max) return null;
  return `${name}() 需要 ${max === Infinity ? `至少 ${min}` : min === max ? min : `${min} 到 ${max}`} 个参数`;
}
export const paramAt = (spec: FunctionSpec, i: number): ParamKind => spec.params[Math.min(i, spec.params.length - 1)];

/** 全部函数的用法，每行一个 */
export const functionUsages = (): string[] => [...FUNCTIONS.values(), ...SPECIAL_FUNCTIONS.values()].map((f) => f.usage);
