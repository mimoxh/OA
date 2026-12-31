/**
 * 等待节点：等一段时间，或等到某个时刻，再继续。
 *
 * - 目标时刻在开始执行时算定，记在 waitRefId 里。恢复时以它为准：提前唤醒、断点重跑都接着等同一时刻，不重新计时。
 * - 等待期间运行为 WAITING，没有租约也不占并发名额；到期由轮询取走（runner.ts），停机错过的在恢复后立即继续。
 * - 没有副作用，执行器中断可以重做。试运行不等待，只给出将等到什么时候。
 */
import { delayIso, delayProblem, delayTarget, delayText, isFixedTime, type DelayConfig, type DelayInput } from "../../core/delay";
import type { ExpressionContext } from "../../core/expression";
import type { NodeEffect, NodeExecution, NodeResult } from "../engine";
import { DELAY_WAIT } from "../wait";
import { NodeError, done, evaluate } from "./value";

/** 只用到节点的配置；类型登记进 schema.ts 之后由 NODE_ADAPTERS 检查是否符合 NodeAdapter */
type Node = { config: DelayConfig };
type Execution = Pick<NodeExecution, "input" | "run" | "now">;

const waitUntil = (target: Date): NodeResult => ({ status: "waiting", kind: DELAY_WAIT, refId: target.toISOString(), resumeAt: target });

function targetOf({ input, now }: Pick<Execution, "input" | "now">): number {
  const result = delayTarget(input as DelayInput, now().getTime());
  if ("problem" in result) throw new NodeError("node_failed", result.problem);
  return result.target;
}

export const delayNode = {
  effect: (): NodeEffect => "read",
  validate: ({ config }: Node) => delayProblem(config),
  resolveInput: ({ config }: Node, scope: ExpressionContext): DelayInput => (config.mode === "duration" || isFixedTime(config.until) ? config : { mode: "until", until: evaluate(config.until, scope) }),
  /** 执行器只对有副作用的节点调用 dryRun，只读节点在试运行里也走 execute，所以在这里转过去 */
  execute: async (x: Execution): Promise<NodeResult> => (x.run.mode === "TRIAL" ? delayNode.dryRun(x) : waitUntil(new Date(targetOf(x)))),
  async dryRun(x: Pick<Execution, "input" | "now">): Promise<NodeResult> {
    const target = targetOf(x);
    return done({ simulated: true, until: delayIso(target), message: `将等待至 ${delayText(target)}` });
  },
  async resume({ wait, now }: Pick<Execution, "now"> & { wait: { refId: string | null } }): Promise<NodeResult> {
    const target = new Date(wait.refId ?? NaN);
    if (Number.isNaN(target.getTime())) throw new NodeError("internal_error", "等待的目标时刻已丢失");
    return now() < target ? waitUntil(target) : done({ until: delayIso(target.getTime()) });
  },
};
