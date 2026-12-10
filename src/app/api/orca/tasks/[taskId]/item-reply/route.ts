import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { assertCanApproveOrMergeOrcaTask } from "@/lib/orca/guard";
import { enqueueBotItemReply } from "@/lib/orca/v3/bot-led";
import { z } from "zod";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  answer: z.string().trim().max(4000).optional(),
  optionLabel: z.string().trim().max(200).optional(),
  version: z.number().int().min(0),
});

/** E11：BOT_LED 工作项拍板回复，乐观版本号防并发覆盖。 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const { taskId } = await ctx.params;
    // 鉴权全部先于请求体解析：PMS 启用 + 任务可见 + 拍板权限
    const user = await requireOrcaRouteUser("member", "bot_item_reply", { taskId });
    const run = await db.taskOrcaRun.findUnique({ where: { taskId }, include: { task: { select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true } } } });
    if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
    await assertCanApproveOrMergeOrcaTask(db, user, run.task, "bot_item_reply");

    const parsed = bodySchema.safeParse(await readOrcaJsonBody(req));
    if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "参数不正确");
    const v = parsed.data;
    if (!v.answer && !v.optionLabel) throw new OrcaPluginError(400, "invalid_payload", "answer 与 optionLabel 至少提供一个");

    if (!run.botItemUid) throw new OrcaPluginError(409, "bot_item_not_bound", "BOT_LED 任务尚未关联 Bot 工作项");
    const item = await db.orcaBotItem.findUnique({ where: { botId_uid: { botId: run.assignedBotId, uid: run.botItemUid } }, select: { version: true } });
    if (!item) throw new OrcaPluginError(404, "not_found", "Bot 工作项不存在");
    if (item.version !== v.version) throw new OrcaPluginError(409, "version_conflict", "工作项已被更新，请刷新后重试");

    const text = v.optionLabel ? `选择：${v.optionLabel}${v.answer ? `\n${v.answer}` : ""}` : v.answer!;
    const res = await enqueueBotItemReply(db, { runId: run.id, userId: user.id, decision: "feedback", text });
    return Response.json(res, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
