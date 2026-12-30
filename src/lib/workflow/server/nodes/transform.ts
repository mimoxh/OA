import type { NodeAdapters } from "../engine";
import { NodeError, conformFields, done, evaluateArgs } from "./value";

export const transformNode: NodeAdapters["transform"] = {
  effect: () => "read",
  validate: () => null,
  resolveInput: (node, scope) => evaluateArgs(node.config.fields, scope),
  // 静态检查放过了 any，这里按声明的类型再查一次
  async execute({ node, input }) {
    const problems: string[] = [];
    const output = conformFields(input as Record<string, unknown>, node.config.fields, problems);
    if (problems.length) throw new NodeError("expression_error", problems.join("；"));
    return done(output);
  },
};
