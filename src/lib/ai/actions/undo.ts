/**
 * L1 执行回执的一键撤销：按撤销信息以撤销人的当前身份（实时权限）恢复原状。
 * 文档类撤销经协同服务写入，不能放在数据库事务里（external）；其余在网关事务内执行。
 * 撤销前校验目标仍是执行后的状态：执行后又被他人修改时拒绝撤销，避免覆盖后续修改。
 */
import type { CustomerStatus } from "@/generated/prisma/client";
import * as crm from "@/lib/crm/service";
import { broadcastToDoc } from "@/lib/docs/collab-client";
import * as dbRows from "@/lib/docs/database/rows";
import * as docs from "@/lib/docs/service";
import { setConversationPrefs } from "@/lib/im/service";
import { queueTaskChanged } from "@/lib/im/task-cards";
import * as inbox from "@/lib/inbox/service";
import * as cal from "@/lib/oa/calendar-service";
import * as pms from "@/lib/pms/service";
import { deleteTaskAttachment } from "@/lib/pms/task-attachments";
import type { db as Db } from "@/lib/db";
import { actorOf, ToolDenied } from "./domains/common";
import { rowMatches } from "./domains/database";
import { taskMatches } from "./domains/pms";
import { restoreWorkflowDraft } from "./domains/workflow";
import type { ActionContext, UndoSpec } from "./types";

export function isExternalUndo(spec: UndoSpec): boolean {
  return spec.type === "doc_version" || spec.type === "doc_trash" || spec.type === "doc_untrash";
}

const broadcastTrashed = (userId: string, documentId: string) => broadcastToDoc(userId, documentId, { type: "trashed" });

/** 执行撤销，返回给用户看的结果说明 */
export async function applyUndo(ctx: ActionContext, spec: UndoSpec): Promise<string> {
  const { client, user } = ctx;
  switch (spec.type) {
    case "doc_version":
      await docs.restoreDocVersion(client, user, spec.versionId);
      return "文档已恢复到修订前的版本";
    case "doc_trash":
      await docs.trashDocument(client, user, spec.documentId);
      await broadcastTrashed(user.id, spec.documentId);
      return spec.restored ? "恢复的文档已重新移入回收站" : "新建的文档已移入回收站";
    case "doc_untrash": {
      const d = await client.document.findUnique({ where: { id: spec.documentId }, select: { deletedAt: true } });
      if (!d) throw new ToolDenied("文档已被彻底删除，无法撤销");
      if (!d.deletedAt || d.deletedAt.toISOString() !== spec.deletedAt) throw new ToolDenied("文档已不在这次移入的回收站状态，无法撤销");
      const restored = await (client as typeof Db).$transaction((tx) => docs.restoreDocument(tx, user, spec.documentId));
      if (!restored) throw new ToolDenied("文档已不在回收站中");
      await broadcastTrashed(user.id, spec.documentId);
      return "文档已从回收站恢复";
    }
    case "doc_move": {
      const d = await client.document.findUnique({ where: { id: spec.documentId }, select: { spaceId: true, parentId: true, deletedAt: true } });
      if (!d || d.deletedAt) throw new ToolDenied("文档已被删除，无法撤销");
      if (d.spaceId !== spec.to.spaceId || (d.parentId ?? null) !== spec.to.parentId) throw new ToolDenied("文档在移动后又被调整过位置，无法撤销");
      const { from } = spec;
      const next = from.nextSiblingId
        ? await client.document.findFirst({ where: { id: from.nextSiblingId, spaceId: from.spaceId, parentId: from.parentId, deletedAt: null }, select: { id: true } })
        : null;
      const back: docs.MoveDocumentInput = next
        ? { id: spec.documentId, targetId: next.id, spaceId: from.spaceId, position: "before" }
        : from.parentId
          ? { id: spec.documentId, targetId: from.parentId, spaceId: from.spaceId, position: "inside" }
          : { id: spec.documentId, spaceId: from.spaceId, position: "end" };
      await docs.moveDocument(client, user, back);
      return "文档已放回原来的位置";
    }
    case "doc_comment_delete": {
      if (!(await client.comment.findUnique({ where: { id: spec.commentId }, select: { id: true } }))) throw new ToolDenied("评论已被删除");
      await docs.deleteDocComment(client, user, spec.commentId);
      return "评论已删除";
    }
    case "db_rows_trash": {
      const n = await dbRows.trashRows(client, user, spec.databaseId, spec.rowIds);
      if (!n) throw new ToolDenied("新增的记录已被删除");
      return `新增的 ${n} 条记录已移入回收站`;
    }
    case "db_row_values": {
      const row = (await dbRows.liveRows(client, spec.databaseId, { ids: [spec.rowId] }))[0];
      if (!row) throw new ToolDenied("记录已被删除，无法撤销");
      if (!rowMatches(row, spec.after)) throw new ToolDenied("记录在修改后又被改动过，无法撤销");
      await dbRows.updateRow(client, user, spec.databaseId, spec.rowId, { title: spec.before.title, properties: spec.before.properties as dbRows.RowPatchInput["properties"] });
      return "记录已恢复为修改前的值";
    }
    case "conversation_pref": {
      const m = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: spec.conversationId, userId: user.id } }, select: { pinned: true, muted: true } });
      if (!m) throw new ToolDenied("你已不在该会话中，无法撤销");
      const changed = (Object.keys(spec.after) as ("pinned" | "muted")[]).some((k) => m[k] !== spec.after[k]);
      if (changed) throw new ToolDenied("会话设置在执行后又被修改过，无法撤销");
      await setConversationPrefs(client, user.id, spec.conversationId, spec.before);
      return "会话置顶 / 免打扰已恢复";
    }
    case "task_attachments_remove": {
      const left = await client.taskAttachment.findMany({ where: { id: { in: spec.attachmentIds }, taskId: spec.taskId }, select: { id: true } });
      if (!left.length) throw new ToolDenied("这些附件已经被移除");
      for (const { id } of left) await deleteTaskAttachment(client, actorOf(ctx), spec.taskId, id);
      await queueTaskChanged(client, [spec.taskId]);
      return `已移除本次添加的 ${left.length} 个附件`;
    }
    case "workflow_draft":
      await restoreWorkflowDraft(ctx, spec.workflowId, spec.restore);
      return "流程草稿已恢复为修改前的内容";
    case "timelog_delete": {
      if (!(await client.timeLog.findUnique({ where: { id: spec.timeLogId }, select: { id: true } }))) throw new ToolDenied("工时记录已被删除");
      await pms.deleteTimeLog(client, actorOf(ctx), spec.timeLogId);
      return "登记的工时已删除";
    }
    case "task_delete": {
      let n = 0;
      for (const id of spec.taskIds) {
        if (!(await client.task.findUnique({ where: { id }, select: { id: true } }))) continue;
        await pms.deleteTask(client, actorOf(ctx), id);
        n++;
      }
      if (!n) throw new ToolDenied("任务已被删除");
      return "新建的任务已删除";
    }
    case "task_snapshot": {
      const t = await client.task.findUnique({ where: { id: spec.taskId } });
      if (!t) throw new ToolDenied("任务已被删除，无法撤销");
      if (!taskMatches(t, spec.after)) throw new ToolDenied("任务在执行后又被修改过，无法撤销");
      await pms.updateTask(client, actorOf(ctx), spec.taskId, spec.before as pms.TaskInput);
      return "任务已恢复为修改前的状态";
    }
    case "event_rsvp": {
      const att = await client.eventAttendee.findFirst({ where: { eventId: spec.eventId, userId: user.id, event: { deletedAt: null } } });
      if (!att) throw new ToolDenied("你已不是该日程的参会人，无法撤销");
      if (att.status !== spec.after) throw new ToolDenied("日程回复在执行后又被修改过，无法撤销");
      await cal.setAttendeeStatus(client, user.id, spec.eventId, spec.before);
      return "日程回复已恢复";
    }
    case "notification_read":
      await inbox.setNotificationsRead(client, user.id, spec.ids, false);
      return "通知已恢复为未读";
    case "comment_delete": {
      if (!(await client.comment.findUnique({ where: { id: spec.commentId }, select: { id: true } }))) throw new ToolDenied("评论已被删除");
      await pms.deleteTaskComment(client, actorOf(ctx), spec.commentId);
      return "评论已删除";
    }
    case "opportunity_stage": {
      // 乐观锁：商机仍是执行后的阶段才撤销；经业务服务按撤销人当前的 CRM 数据范围恢复
      const o = await client.opportunity.findUnique({ where: { id: spec.opportunityId }, select: { stage: true } });
      if (!o) throw new ToolDenied("商机已被删除，无法撤销");
      if (o.stage !== spec.after.stage) throw new ToolDenied("商机阶段在执行后又被修改过，无法撤销");
      await crm.changeOpportunityStage(client, actorOf(ctx), spec.opportunityId, spec.before.stage as (typeof crm.STAGES)[number], spec.before.lostReason);
      await client.opportunity.update({ where: { id: spec.opportunityId }, data: { probability: spec.before.probability, lostReason: spec.before.lostReason } });
      if (spec.customer) {
        const c = spec.customer;
        await client.customer.updateMany({ where: { id: c.id, status: c.after as CustomerStatus }, data: { status: c.before as CustomerStatus } });
      }
      return "商机已恢复到推进前的阶段";
    }
  }
}
