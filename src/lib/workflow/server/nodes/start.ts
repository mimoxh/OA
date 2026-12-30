import type { NodeAdapters } from "../engine";
import { NodeError, conform, done, isRecord } from "./value";

/** 输出声明的全部字段；选填没填为 null，没声明的字段丢弃 */
export const startNode: NodeAdapters["start"] = {
  effect: () => "read",
  validate: () => null,
  // 执行器直接用运行的输入，不调用这里
  resolveInput: () => ({}),
  async execute({ node, input }) {
    const given = isRecord(input) ? input : {};
    const problems: string[] = [];
    const output = Object.fromEntries(
      node.config.fields.map(({ key, label, type, required }) => {
        const value = Object.hasOwn(given, key) ? given[key] : null;
        const name = label ? `${label}（${key}）` : key;
        if (value !== null && !(required && typeof value === "string" && !value.trim())) return [key, conform(value, type, name, problems)];
        if (required) problems.push(`${name} 为必填`);
        return [key, null];
      }),
    );
    if (problems.length) throw new NodeError("node_failed", `运行输入不正确：${problems.join("；")}`);
    return done(output);
  },
};
