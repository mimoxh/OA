import { MAX_NODE_PAYLOAD_BYTES } from "../limits";
import { ANY, BOOLEAN, NUMBER, STRING, type ValueType } from "./value-type";

/** 参数类型：scalar 为文本 / 数字 / 是否，list 为文本或列表 */
export type ParamKind = "string" | "number" | "array" | "scalar" | "list" | "any";

export const PARAM_NAMES: Record<ParamKind, string> = { string: "文本", number: "数字", array: "列表", scalar: "文本、数字或是/否", list: "文本或列表", any: "任意值" };

export const paramAccepts = (param: ParamKind, kind: ValueType["kind"]): boolean =>
  param === "any" || param === kind || (param === "scalar" && (kind === "string" || kind === "number" || kind === "boolean")) || (param === "list" && (kind === "string" || kind === "array"));

/** 函数内可用的资源控制：按处理的元素数计步，参数不合要求时报错 */
export type CallTools = { charge: (steps: number) => void; fail: (message: string) => never; tooLarge: () => never };

export type FunctionSpec = {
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

/** 白名单。default() 需要延迟求值，在检查器与求值器里单独处理 */
export const FUNCTIONS: ReadonlyMap<string, FunctionSpec> = new Map([
  ["len", define<[string | unknown[]]>({ params: ["list"], returns: NUMBER, run: ([v]) => v.length })],
  ["str", define<[unknown]>({ params: ["scalar"], acceptsNull: true, returns: STRING, run: ([v]) => text(v) })],
  [
    "num",
    define<[string | number | boolean]>({
      params: ["scalar"],
      returns: NUMBER,
      run: ([v], { fail }) => {
        const n = typeof v === "string" && !v.trim() ? NaN : Number(v);
        return Number.isFinite(n) ? n : fail("无法转换为数字");
      },
    }),
  ],
  // json 的入参可能很大，但不超过单个节点的输出上限；结果大小由求值器检查
  ["json", define<[unknown]>({ params: ["any"], acceptsNull: true, returns: STRING, run: ([v]) => JSON.stringify(v) })],
  ["lower", define<[string]>({ params: ["string"], returns: STRING, run: ([s]) => s.toLowerCase() })],
  ["upper", define<[string]>({ params: ["string"], returns: STRING, run: ([s]) => s.toUpperCase() })],
  ["trim", define<[string]>({ params: ["string"], returns: STRING, run: ([s]) => s.trim() })],
  ["startsWith", define<[string, string]>({ params: ["string", "string"], returns: BOOLEAN, run: ([s, p]) => s.startsWith(p) })],
  ["endsWith", define<[string, string]>({ params: ["string", "string"], returns: BOOLEAN, run: ([s, p]) => s.endsWith(p) })],
  [
    "contains",
    define<[string | unknown[], unknown]>({
      params: ["list", "scalar"],
      returns: BOOLEAN,
      run: ([list, v], { charge, fail }) => {
        if (typeof list === "string") return typeof v === "string" ? list.includes(v) : fail("在文本中查找时，第 2 个参数应为文本");
        charge(list.length);
        return list.includes(v);
      },
    }),
  ],
  [
    "join",
    define<[unknown[], string]>({
      params: ["array", "string"],
      returns: STRING,
      run: ([list, sep], { charge, fail, tooLarge }) => {
        charge(list.length);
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
      params: ["list", "number", "number"],
      min: 2,
      returns: ([list]) => list ?? ANY,
      run: ([list, from, to], { charge }) => {
        charge(typeof list === "string" ? 1 : list.length);
        return list.slice(from, to);
      },
    }),
  ],
  [
    "round",
    define<[number, number?]>({
      params: ["number", "number"],
      min: 1,
      returns: NUMBER,
      run: ([n, digits = 0], { fail }) => (Number.isInteger(digits) && digits >= 0 && digits <= 10 ? roundTo(n, digits) : fail("小数位数应为 0 到 10 的整数")),
    }),
  ],
  ["floor", define<[number]>({ params: ["number"], returns: NUMBER, run: ([n]) => Math.floor(n) })],
  ["ceil", define<[number]>({ params: ["number"], returns: NUMBER, run: ([n]) => Math.ceil(n) })],
  ["abs", define<[number]>({ params: ["number"], returns: NUMBER, run: ([n]) => Math.abs(n) })],
  ["min", define<number[]>({ params: ["number"], rest: true, returns: NUMBER, run: (ns) => Math.min(...ns) })],
  ["max", define<number[]>({ params: ["number"], rest: true, returns: NUMBER, run: (ns) => Math.max(...ns) })],
]);

/** 参数个数不对时的说明，正确为 null */
export function arityError(name: string, spec: FunctionSpec, count: number): string | null {
  const min = spec.min ?? spec.params.length;
  const max = spec.rest ? Infinity : spec.params.length;
  if (count >= min && count <= max) return null;
  return `${name}() 需要 ${max === Infinity ? `至少 ${min}` : min === max ? min : `${min} 到 ${max}`} 个参数`;
}
export const paramAt = (spec: FunctionSpec, i: number): ParamKind => spec.params[Math.min(i, spec.params.length - 1)];
