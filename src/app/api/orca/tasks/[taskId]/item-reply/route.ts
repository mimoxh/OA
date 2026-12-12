import type { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { assertCanApproveOrMergeOrcaTask, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { assertOrcaItemBotAccess } from "@/lib/orca/ownership";
import { submitBotItemDecision } from "@/lib/orca/session-chat";
import { normalizeDecision } from "@/lib/orca/v3/decision";

export const dynamic = "force-dynamic";

const v4BodySchema = z.object({
  botId: z.string().min(1).optional(),
  itemUid: z.string().min(1).optional(),
  version: z.number().int().min(0),
  eventId: z.string().max(120).nullish(),
  picks: z.record(z.string(), z.array(z.string())).optional(),
  note: z.string().trim().max(4000).optional(),
  // 过渡兼容旧请求体
  answer: z.string().trim().max(4000).optional(),
  optionLabel: z.string().trim().max(240).optional(),
});

/** 任务侧 Bot 工作项拍板回复（支持 BOT_LED 与轻量关联事项，经 Bot 会话送达）。 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const { taskId } = await ctx.params;
    // 鉴权全部先于请求体解析：PMS 启用 + 任务可见 + 拍板权限
    const user = await requireOrcaRouteUser("member", "bot_item_reply", { taskId });
    const task = await db.task.findUnique({
      where: { id: taskId },
      select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
    });
    if (!task) throw new OrcaPluginError(404, "not_found", "任务不存在");
    await assertCanApproveOrMergeOrcaTask(db, user, task, "bot_item_reply");

    const parsed = v4BodySchema.safeParse(await readOrcaJsonBody(req));
    if (!parsed.success) {
      throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "参数不正确");
    }
    const v = parsed.data;

    const run = await db.taskOrcaRun.findUnique({
      where: { taskId },
      select: { id: true, assignedBotId: true, botItemUid: true },
    });

    const botId = v.botId ?? run?.assignedBotId ?? null;
    const itemUid = v.itemUid ?? run?.botItemUid ?? null;
    if (!botId || !itemUid) {
      if (run && !run.botItemUid) {
        throw new OrcaPluginError(409, "bot_item_not_bound", "BOT_LED 任务尚未关联 Bot 工作项");
      }
      throw new OrcaPluginError(404, "run_not_found", "该任务尚未关联 Bot 工作项");
    }
    await assertOrcaItemBotAccess(db, user, botId, `task_item_reply:${itemUid}`);

    // 若调用方传入新格式 picks 直接转发；否则将旧 optionLabel/answer 归一成 picks/note
    let picks = v.picks;
    let note = v.note ?? v.answer;
    if (picks === undefined) {
      if (!v.answer && !v.optionLabel) {
        throw new OrcaPluginError(400, "invalid_payload", "answer 与 optionLabel 至少提供一个");
      }
      picks = {};
      if (v.optionLabel) {
        const item = await db.orcaBotItem.findUnique({
          where: { botId_uid: { botId, uid: itemUid } },
          select: { questionJson: true },
        });
        const set = normalizeDecision(item?.questionJson);
        const matchedQ = set?.questions.find((q) => q.options.some((o) => o.label === v.optionLabel));
        if (matchedQ) picks[matchedQ.id] = [v.optionLabel];
        else note = [v.optionLabel, note].filter(Boolean).join("\n\n");
      }
    }

    const res = await submitBotItemDecision(db, user, {
      botId,
      itemUid,
      version: v.version,
      ...(v.eventId !== undefined ? { eventId: v.eventId } : {}),
      picks,
      note: note || undefined,
      via: { kind: "task", taskId, ...(run ? { runId: run.id } : {}) },
    });
    return Response.json(res, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
