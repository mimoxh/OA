/**
 * Skill 节点：按版本固定的修订取出内容，交给它封装的 AI / HTTP / MCP / OA 动作节点执行，那些节点的检查、授权与脱敏照旧生效。
 *
 * - 已发布版本只用送审时固定的修订；试运行用最新修订，有副作用的调用只模拟。
 * - OA 写动作一律经网关判级：需要拍板的发待拍板卡到运行身份与助手的私聊，运行等待本人处理后继续。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import { isAiActionName } from "@/lib/ai/actions/catalog";
import { runActionCall } from "@/lib/ai/actions/gateway";
import { actionDef, parseActionInput } from "@/lib/ai/actions/registry";
import type { ActionResult } from "@/lib/ai/actions/types";
import { ensureDirectChat } from "@/lib/ai/hermes-chat";
import type { AiToolChat } from "@/lib/ai/tools/context";
import { loadAiViewer, visibleAiAgentWhere } from "@/lib/ai/visibility";
import { appName, moduleOfPermission } from "@/lib/apps";
import { getDisabledApps } from "@/lib/apps-store";
import { hasPermission } from "@/lib/permissions";
import { SKILL_INPUTS, checkSkillArgs, resolveSkillRevision, toCallNode, type ResolvedSkill, type SkillCallNode } from "../../connect/skills";
import type { WorkflowNode } from "../../core/types";
import type { WorkflowDependency } from "../../publish-shared";
import type { NodeAdapter, NodeAdapters, NodeExecution, NodeResult } from "../engine";
import { aiNode } from "./ai";
import { httpNode } from "./http";
import { mcpNode } from "./mcp";
import { assertAvailable, isReadAction, oaReadNode, toolContext } from "./oa-read";
import { readRunInput } from "./start";
import { NodeError, done, evaluateArgs } from "./value";

type SkillExecution = NodeExecution<Extract<WorkflowNode, { type: "skill" }>>;
type ActionCall = NodeExecution<Extract<WorkflowNode, { type: "action" }>>;

/** 等待拍板的 waitKind，refId 为 AiActionDraft.id */
const DRAFT_WAIT = "ai_draft";
const DRAFT_POLL_MS = 60_000;
/** 确认后这么久还没有结果，视为执行中断 */
const DRAFT_STUCK_MS = 10 * 60_000;

const INNER = { ai: aiNode, http: httpNode, mcp: mcpNode, action: oaReadNode } as unknown as Record<SkillCallNode["type"], NodeAdapter>;

export const skillNode: NodeAdapters["skill"] = {
  // 封装了什么要查数据库才知道，一律按写入：中断后不自动重做，试运行走 dryRun
  effect: () => "write",
  validate: (node) => (node.config.skillId ? null : "请选择 Skill"),
  resolveInput: (node, scope) => evaluateArgs(node.config.args, scope),
  execute: call,
  dryRun: call,
  async resume({ client, wait, now }) {
    const draft = wait.kind === DRAFT_WAIT && wait.refId ? await client.aiActionDraft.findUnique({ where: { id: wait.refId } }) : null;
    if (!draft) throw new NodeError("node_failed", "待拍板的卡片已不存在，动作没有执行");
    return afterDecision(draft, now());
  },
};

async function loadSkill({ client, node, run }: SkillExecution): Promise<ResolvedSkill> {
  const { skillId } = node.config;
  let revision: number | undefined;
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
  if (node.type === "action" && !isReadAction(node.config.actionKey)) return writeAction(inner as ActionCall);
  const problem = adapter.validate(node);
  if (problem) throw new NodeError("node_failed", problem);
  return x.run.mode === "TRIAL" && adapter.effect(node) === "write" ? adapter.dryRun!(inner) : adapter.execute(inner);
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

// ───────────── OA 写动作 ─────────────

async function writeAction(x: ActionCall): Promise<NodeResult> {
  const { actionKey: name } = x.node.config;
  const def = isAiActionName(name) ? actionDef(name) : undefined;
  if (!def) throw new NodeError("node_not_available", `动作「${name}」不存在或不可用`);
  const args = x.input as Record<string, unknown>;
  const ctx = await toolContext(x);
  if (x.run.mode === "TRIAL") {
    // 动作只看有没有会话，不会用到它；试运行不为此新建私聊
    assertAvailable({ ...ctx, chat: { conversationId: "", botUserId: "", replyToId: null, threadRootId: null } }, def.name);
    parseActionInput(def, args);
    return done({ status: "simulated", simulated: true, action: def.name, arguments: args });
  }
  const { agentId, chat } = await cardChat(x);
  Object.assign(ctx, { agentId, chat });
  assertAvailable(ctx, def.name);
  const result = (await runActionCall(ctx, def.name, args)) as Record<string, unknown>;
  if (result.status === "pending_confirmation") return { status: "waiting", kind: DRAFT_WAIT, refId: String(result.draftId), resumeAt: new Date(x.now().getTime() + DRAFT_POLL_MS) };
  if (result.status === "cancelled") throw cancelled();
  // note 是写给模型看的
  return done(Object.fromEntries(Object.entries(result).filter(([key]) => key !== "note")));
}

/** 回执与待拍板卡只发给运行身份本人：与其可用助手的私聊 */
async function cardChat({ client, identity }: ActionCall): Promise<{ agentId: string; chat: AiToolChat }> {
  const viewer = await loadAiViewer(client, identity.userId);
  const agent = viewer && (await client.aiAgent.findFirst({ where: { AND: [visibleAiAgentWhere(viewer), { botUser: { is: { active: true } } }] }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, botUserId: true } }));
  if (!agent) throw new NodeError("node_failed", "运行身份没有可用的 AI 助手，无法发送回执与待拍板卡片");
  const { conversationId } = await client.$transaction((tx) => ensureDirectChat(tx, identity.userId, agent.botUserId));
  return { agentId: agent.id, chat: { conversationId, botUserId: agent.botUserId, replyToId: null, threadRootId: null } };
}

const cancelled = () => new NodeError("node_failed", "待拍板的卡片已被取消，动作没有执行");

/** 执行失败的卡片可以修正后再次确认，与未处理的一样继续等 */
function afterDecision(draft: AiActionDraft, now: Date): NodeResult {
  const wait: NodeResult = { status: "waiting", kind: DRAFT_WAIT, refId: draft.id, resumeAt: new Date(now.getTime() + DRAFT_POLL_MS) };
  if (draft.status === "PENDING" || draft.status === "FAILED") return wait;
  if (draft.status === "CANCELLED") throw cancelled();
  const result = draft.result ? (JSON.parse(draft.result) as ActionResult) : null;
  if (!result) {
    // 协同类动作先标为已确认再执行
    if (now.getTime() - (draft.decidedAt?.getTime() ?? 0) < DRAFT_STUCK_MS) return wait;
    throw new NodeError("outcome_unknown", "结果不明：动作已确认，但没有得到执行结果，请核对后再处理");
  }
  const { title, href, summary, fields, data } = result;
  return done({ status: draft.status === "UNDONE" ? "undone" : "executed", risk: draft.riskLevel, draftId: draft.id, title, href, ...(summary ? { summary } : {}), ...(fields ? { fields } : {}), ...(data ? { data } : {}) });
}
