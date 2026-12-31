/**
 * JS 脚本节点：在独立子进程的 QuickJS 沙箱里执行 main(input)，返回值就是节点输出。
 *
 * - 脚本没有网络、文件与环境变量，也就没有副作用，试运行与正式运行一样执行。
 * - 输入输出只能是 JSON；NaN、循环引用、函数这类 JSON 会悄悄改写的值直接报错，不带着错误的数据往下走。
 * - 设 WORKFLOW_JS=off 停用。
 */
import "server-only";
import type { ExpressionContext } from "../../core/expression";
import { MAX_NODE_PAYLOAD_BYTES } from "../../core/limits";
import { utf8Bytes } from "../../core/schema";
import { JS_MEMORY_MB, JS_TIMEOUT_MS, MAX_JS_CODE_LENGTH } from "../../js-node-shared";
import { SandboxError, runInChild } from "../../sandbox/child";
import type { NodeExecution, NodeResult } from "../engine";
import { NodeError, done, evaluateArgs } from "./value";

/** 启动进程与排队的余量，不占脚本自己的时间。同时只有两个子进程，前面的脚本最长 30 秒 */
const OVERHEAD_MS = 45_000;

export type JsNode = {
  id: string;
  type: "js";
  /** inputs：main 的参数里的字段名与求值的表达式 */
  config: { code: string; inputs: { key: string; value: string }[]; timeoutMs: number; memoryMb: number };
};

const disabledProblem = () => (process.env.WORKFLOW_JS === "off" ? "JS 脚本节点已停用，请联系管理员" : null);

const outside = (v: number, { min, max }: { min: number; max: number }) => !Number.isInteger(v) || v < min || v > max;

function validate({ config: { code, inputs, timeoutMs, memoryMb } }: JsNode): string | null {
  const off = disabledProblem();
  if (off) return off;
  if (!code.trim()) return "请填写脚本";
  if (code.length > MAX_JS_CODE_LENGTH) return `脚本不能超过 ${MAX_JS_CODE_LENGTH.toLocaleString("en-US")} 个字符`;
  if (!/\bmain\b/.test(code)) return "脚本要有 main(input) 函数";
  if (outside(timeoutMs, JS_TIMEOUT_MS)) return `超时应为 ${JS_TIMEOUT_MS.min} 到 ${JS_TIMEOUT_MS.max} 毫秒的整数`;
  if (outside(memoryMb, JS_MEMORY_MB)) return `内存应为 ${JS_MEMORY_MB.min} 到 ${JS_MEMORY_MB.max} MB 的整数`;
  const seen = new Set<string>();
  for (const { key, value } of inputs) {
    if (!/^[A-Za-z_]\w{0,63}$/.test(key)) return `输入变量「${key}」只能用字母、数字和下划线，不能以数字开头`;
    if (seen.has(key)) return `输入变量「${key}」重复`;
    if (!value.trim()) return `输入变量「${key}」没有绑定`;
    seen.add(key);
  }
  return null;
}

function assertJsonInput(input: unknown): void {
  try {
    JSON.stringify(input, (key, v: unknown) => {
      if (typeof v === "number" && !Number.isFinite(v)) throw new NodeError("node_failed", `输入里的「${key}」是 ${v}，JSON 不能表示`);
      if (typeof v === "bigint") throw new NodeError("node_failed", `输入里的「${key}」是 BigInt，JSON 不能表示`);
      return v;
    });
  } catch (e) {
    throw e instanceof NodeError ? e : new NodeError("node_failed", "输入里有循环引用，JSON 不能表示");
  }
}

const tooLarge = () => new NodeError("payload_too_large", `脚本的返回值超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB`);

/** 形状与 NodeAdapter 相同；schema 加入 js 节点后可以直接放进 NODE_ADAPTERS */
export const jsNode = {
  effect: () => "read" as const,
  validate,
  resolveInput: ({ config }: JsNode, scope: ExpressionContext): Record<string, unknown> => evaluateArgs(config.inputs, scope),
  async execute({ node, input, signal }: Pick<NodeExecution, "input" | "signal"> & { node: JsNode }): Promise<NodeResult> {
    const problem = validate(node);
    if (problem) throw new NodeError(disabledProblem() ? "node_not_available" : "node_failed", problem);
    assertJsonInput(input);
    const { code, timeoutMs, memoryMb } = node.config;
    let output: unknown;
    try {
      output = await runInChild("workflow-js", { code, input, mainMs: timeoutMs }, { timeoutMs: timeoutMs + OVERHEAD_MS, maxOutputBytes: 2 * MAX_NODE_PAYLOAD_BYTES, memoryMb, signal });
    } catch (e) {
      if (!(e instanceof SandboxError)) throw e;
      if (e.code === "output_limit") throw tooLarge();
      throw new NodeError("node_failed", e.code === "aborted" ? "运行已停止，脚本没有执行完" : e.message);
    }
    if (utf8Bytes(JSON.stringify(output)) > MAX_NODE_PAYLOAD_BYTES) throw tooLarge();
    return done(output);
  },
};
