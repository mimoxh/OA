/**
 * Skill 节点：按版本固定的修订取出内容，交给它封装的 AI / HTTP / MCP / OA 动作节点执行，那些节点的检查、授权与脱敏照旧生效。
 *
 * - 已发布版本只用送审时固定的修订；试运行用草稿固定的修订，没有固定时用最新修订，有副作用的调用只模拟。
 * - OA 写动作与动作节点走同一套（oa-write.ts）：等待本人拍板，取消或超时走「未通过」出口。
 */
import { appName, moduleOfPermission } from "@/lib/apps";
import { getDisabledApps } from "@/lib/apps-store";
import { hasPermission } from "@/lib/permissions";
import { SKILL_INPUTS, checkSkillArgs, resolveSkillRevision, toCallNode, type ResolvedSkill, type SkillCallNode } from "../../connect/skills";
import type { WorkflowNode } from "../../core/types";
import { pinnedRevision } from "../../editor/skill-pin";
import type { WorkflowDependency } from "../../publish-shared";
import type { NodeAdapter, NodeAdapters, NodeExecution, NodeResult } from "../engine";
import { actionNode } from "./action";
import { aiNode } from "./ai";
import { httpNode } from "./http";
import { mcpNode } from "./mcp";
import { resumeWrite } from "./oa-write";
import { readRunInput } from "./start";
import { NodeError, evaluateArgs } from "./value";

type SkillExecution = NodeExecution<Extract<WorkflowNode, { type: "skill" }>>;

const INNER = { ai: aiNode, http: httpNode, mcp: mcpNode, action: actionNode } as unknown as Record<SkillCallNode["type"], NodeAdapter>;

export const skillNode: NodeAdapters["skill"] = {
  // 封装了什么要查数据库才知道，一律按写入：中断后不自动重做，试运行走 dryRun
  effect: () => "write",
  validate: (node) => (node.config.skillId ? null : "请选择 Skill"),
  resolveInput: (node, scope) => evaluateArgs(node.config.args, scope),
  execute: call,
  dryRun: call,
  // 只有写动作会等待
  resume: resumeWrite,
};

async function loadSkill({ client, node, run }: SkillExecution): Promise<ResolvedSkill> {
  const { skillId } = node.config;
  let revision = pinnedRevision(node.config);
  if (run.mode !== "TRIAL") {
    const version = run.versionId ? await client.workflowVersion.findUnique({ where: { id: run.versionId }, select: { status: true, dependenciesJson: true } }) : null;
    const pinned = version?.status === "APPROVED" ? (JSON.parse(version.dependenciesJson) as WorkflowDependency[]).find((d) => d.kind === "skill" && d.id === skillId) : undefined;
    if (pinned?.kind !== "skill") throw new NodeError("node_failed", "只有发布并通过审批的版本才能调用 Skill");
    revision = pinned.revision;
  }
  const skill = await resolveSkillRevision(client, skillId, revision);
  if ("problem" in skill) throw new NodeError("node_failed", skill.problem);
  return skill;
}

async function call(x: SkillExecution): Promise<NodeResult> {
  const { name, content } = await loadSkill(x);
  const given = x.input as Record<string, unknown>;
  const mismatch = checkSkillArgs(content.params, Object.keys(given));
  if (mismatch) throw new NodeError("node_failed", `Skill「${name}」${mismatch}`);
  const { value, problems } = readRunInput(content.params, given);
  if (problems.length) throw new NodeError("node_failed", `Skill「${name}」的参数不正确：${problems.join("；")}`);

  // 沿用本节点的 id：幂等键等按流程里的节点区分
  const node = { ...toCallNode(content), id: x.node.id };
  const adapter = INNER[node.type];
  const inner = { ...x, node, input: adapter.resolveInput(node, { nodes: { [SKILL_INPUTS]: value }, loops: {} }) };
  await assertRequired(x, adapter.requires?.(node) ?? []);
  const problem = adapter.validate(node);
  if (problem) throw new NodeError("node_failed", problem);
  return x.run.mode === "TRIAL" && (await adapter.effect(node, x)) === "write" ? adapter.dryRun!(inner) : adapter.execute(inner);
}

/** 执行器只按 Skill 节点本身检查权限，封装的节点另需的在这里查 */
async function assertRequired({ client, identity }: SkillExecution, required: ReturnType<NonNullable<NodeAdapter["requires"]>>): Promise<void> {
  if (!required.length) return;
  const disabled = await getDisabledApps(client);
  for (const p of required) {
    const app = moduleOfPermission(p);
    if (app && disabled.has(app)) throw new NodeError("app_disabled", `「${appName(app)}」应用已停用`);
    if (!hasPermission(identity.permissions, p)) throw new NodeError("permission_denied", `运行身份缺少权限 ${p}`);
  }
}
