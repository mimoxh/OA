/**
 * 草稿里固定的 Skill 修订（skill 节点的 pin），画布与服务端共用。
 * 没有 pin 时跟随最新修订；pin 里记着 skillId，节点换了 Skill 后旧的 pin 自动失效。
 */
import { checkSkillArgs, type SkillParam } from "../connect/skills-shared";
import type { WorkflowDefinition, WorkflowNode } from "../core/types";

type SkillNode = Extract<WorkflowNode, { type: "skill" }>;

/** undefined 为跟随最新修订 */
export const pinnedRevision = ({ skillId, pin }: SkillNode["config"]): number | undefined => (pin?.skillId === skillId ? pin.revision : undefined);

export const skillNodesOf = (definition: WorkflowDefinition, skillId: string): SkillNode[] => definition.nodes.filter((n): n is SkillNode => n.type === "skill" && n.config.skillId === skillId);

/** 按 params 检查这个 Skill 的每个节点，返回第一处对不上的说明 */
export function skillPinProblem(definition: WorkflowDefinition, skillId: string, params: readonly SkillParam[]): string | null {
  for (const n of skillNodesOf(definition, skillId)) {
    const problem = checkSkillArgs(params, n.config.args.map((a) => a.key));
    if (problem) return problem;
  }
  return null;
}

/** 把这个 Skill 的全部节点固定到同一个修订 */
export const pinSkill = (definition: WorkflowDefinition, skillId: string, revision: number): WorkflowDefinition => ({
  ...definition,
  nodes: definition.nodes.map((n) => (n.type === "skill" && n.config.skillId === skillId ? { ...n, config: { ...n.config, pin: { skillId, revision } } } : n)),
});
