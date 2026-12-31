/**
 * 多步复合计划元动作 propose_action_plan：同时供内置 AI（function calling）、AI Studio 侧栏与 Hermes MCP 调用。
 * 只生成计划卡（见 ../plan），不执行任何步骤；用户在卡片上勾选并批准后按序执行。
 */
import { z } from "zod";
import { AI_ACTION_OUTPUTS, AI_PLAN_STEP_ACTIONS, type AiActionName } from "../catalog";
import { PLAN_MAX_STEPS, PLAN_MIN_STEPS } from "../plan-shared";
import { defineWriteAction } from "../types";
import { ToolDenied } from "./common";

const OUTPUTS_HINT = AI_PLAN_STEP_ACTIONS.filter((n) => AI_ACTION_OUTPUTS[n])
  .map((n) => `${n}: ${AI_ACTION_OUTPUTS[n]!.join("/")}`)
  .join("；");

const stepSchema = z.object({
  action: z.enum(AI_PLAN_STEP_ACTIONS as [AiActionName, ...AiActionName[]]).describe("这一步调用的写动作名（必须是本助手已启用的动作）"),
  args: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("该动作的参数，与单独调用该动作时完全相同；需要前序步骤新建对象的标识时写 {{$step.N.字段}}（N 从 0 开始，只能引用前面的步骤）"),
  title: z.string().max(80).optional().describe("这一步的简短说明，显示在计划卡上"),
});

const proposePlan = defineWriteAction({
  name: "propose_action_plan",
  access: "write",
  schema: z
    .object({
      title: z.string().trim().min(1).max(80).describe("计划标题，如「文档要点转待办并约评审会」"),
      summary: z.string().max(300).optional().describe("一句话说明这份计划要达成什么"),
      steps: z
        .array(stepSchema)
        .min(PLAN_MIN_STEPS)
        .max(PLAN_MAX_STEPS)
        .describe(`按执行顺序排列的 ${PLAN_MIN_STEPS}~${PLAN_MAX_STEPS} 个写操作步骤。各动作可被引用的产出字段：${OUTPUTS_HINT}`),
    })
    .strict(),
  // 计划卡只能发在聊天里
  available: (ctx) => !!ctx.chat,
  guard: () => {},
  // 计划卡由 ../plan 生成：网关不会为元动作本身生成单步卡片
  override: async (ctx, input) => (await import("../plan")).proposeActionPlan(ctx, input),
  async prepare() {
    throw new ToolDenied("复合计划由计划卡批准后执行");
  },
  async execute() {
    throw new ToolDenied("复合计划由计划卡批准后执行");
  },
});

export const planActions = [proposePlan];
