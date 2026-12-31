/**
 * 无人值守运行失败时通知流程所有者（不依赖 next/*）。身份失效与停用触发由 identity.ts 通知，执行器只会二选一。
 *
 * - 同一流程、同一错误类别从第一次失败起 1 小时内合并：不再新发，只更新那条通知与机器人卡片里的累计次数，已读状态不变。
 * - 只写流程名、错误类别与运行链接。节点的错误明细可能含业务数据，收件人也未必能看，不写进来。
 */
import "server-only";
import type { Tx } from "@/lib/db";
import { botForNotifyType } from "@/lib/im/bots";
import { toMessageDTO } from "@/lib/im/queries";
import { getOrCreateBotConversation } from "@/lib/im/service";
import type { Card } from "@/lib/im/types";
import { queueEvent } from "@/lib/realtime/buffer";
import { notify } from "@/lib/services/notify";
import { RUN_ERROR_LABELS, type RunErrorCode } from "../run-errors";
import { UNATTENDED_RUN, isUnattended, managerIds } from "./identity";

const MERGE_MS = 3_600_000;
/** 流程页面的地址。改路由的分支合入后换成 ../href 的 workflowHref */
const WORKFLOW_BASE = "/studio/workflows";

type FailedRun = { id: string; workflowId: string; mode: string; triggerKind: string };

/** 运行因 code 失败后调用，与写入失败状态在同一事务。手动运行与试运行有人在场，不通知 */
export async function handleRunFailed(tx: Tx, run: FailedRun, code: RunErrorCode): Promise<void> {
  if (!isUnattended(run)) return;
  const { finishedAt } = await tx.workflowRun.findUniqueOrThrow({ where: { id: run.id }, select: { finishedAt: true } });
  const workflow = await tx.workflow.findUniqueOrThrow({ where: { id: run.workflowId }, select: { name: true, ownerId: true, owner: { select: { active: true } } } });
  const fresh: string[] = [];
  for (const userId of workflow.owner.active ? [workflow.ownerId] : await managerIds(tx, workflow.ownerId)) {
    if (!(await mergeInto(tx, userId, run.workflowId, code, finishedAt!))) fresh.push(userId);
  }
  await notify(tx, { userIds: fresh, type: "system", title: `工作流「${workflow.name}」运行失败`, body: bodyOf(code, 1), link: `${runsOf(run.workflowId)}${run.id}` });
}

const runsOf = (workflowId: string) => `${WORKFLOW_BASE}/${workflowId}/runs/`;
/** 查找可以合并的通知也靠它 */
const tagOf = (code: RunErrorCode) => `（${code}）`;
const bodyOf = (code: RunErrorCode, count: number) => `${RUN_ERROR_LABELS[code]}${tagOf(code)}。${count > 1 ? `1 小时内累计 ${count} 次。` : ""}请打开运行记录查看原因。`;

/** 收件人已有 1 小时内的同类通知时更新它的次数；没有则返回 false */
async function mergeInto(tx: Tx, userId: string, workflowId: string, code: RunErrorCode, now: Date): Promise<boolean> {
  const prefix = runsOf(workflowId);
  const last = await tx.notification.findFirst({ where: { userId, type: "system", link: { startsWith: prefix }, body: { contains: tagOf(code) } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true, link: true } });
  if (!last?.link) return false;
  // 时间窗与次数都按运行记录算，不解析正文
  const first = await tx.workflowRun.findUnique({ where: { id: last.link.slice(prefix.length) }, select: { finishedAt: true } });
  if (!first?.finishedAt || now.getTime() - first.finishedAt.getTime() >= MERGE_MS) return false;
  const count = await tx.workflowRun.count({ where: { ...UNATTENDED_RUN, workflowId, status: "FAILED", error: code, finishedAt: { gte: first.finishedAt, lte: now } } });
  const body = bodyOf(code, count);
  await tx.notification.update({ where: { id: last.id }, data: { body } });
  queueEvent([userId], { type: "notification.new" });
  await updateCard(tx, userId, last.link, body);
  return true;
}

/** notify 投递的机器人卡片，用户可能已经删掉 */
async function updateCard(tx: Tx, userId: string, link: string, body: string): Promise<void> {
  const { id: conversationId } = await getOrCreateBotConversation(tx, userId, botForNotifyType("system"));
  const message = await tx.message.findFirst({ where: { conversationId, type: "CARD", recalledAt: null, content: { contains: JSON.stringify(link) } }, orderBy: { seq: "desc" }, select: { id: true, content: true } });
  if (!message) return;
  const content = JSON.stringify({ ...(JSON.parse(message.content) as Card), body });
  const updated = await tx.message.update({ where: { id: message.id }, data: { content }, include: { sender: { select: { id: true, name: true, avatarColor: true } } } });
  queueEvent([userId], { type: "message.updated", conversationId, message: await toMessageDTO(tx, updated) });
}
