import type { NodeAdapters } from "../engine";
import type { WorkflowNode } from "../../core/types";
import { NodeError, conform, done, isRecord } from "./value";

type StartField = Extract<WorkflowNode, { type: "start" }>["config"]["fields"][number];

/** 按声明的字段整理运行输入：选填没填为 null，没声明的字段丢弃 */
export function readRunInput(fields: readonly StartField[], input: unknown): { value: Record<string, unknown>; problems: string[] } {
  const given = isRecord(input) ? input : {};
  const problems: string[] = [];
  const value = Object.fromEntries(
    fields.map(({ key, label, type, required }) => {
      const v = Object.hasOwn(given, key) ? given[key] : null;
      const name = label ? `${label}（${key}）` : key;
      if (v !== null && !(required && typeof v === "string" && !v.trim())) return [key, conform(v, type, name, problems)];
      if (required) problems.push(`${name} 为必填`);
      return [key, null];
    }),
  );
  return { value, problems };
}

export const startNode: NodeAdapters["start"] = {
  effect: () => "read",
  validate: () => null,
  // 执行器直接用运行的输入，不调用这里
  resolveInput: () => ({}),
  async execute({ node, input }) {
    const { value, problems } = readRunInput(node.config.fields, input);
    if (problems.length) throw new NodeError("node_failed", `运行输入不正确：${problems.join("；")}`);
    return done(value);
  },
};
