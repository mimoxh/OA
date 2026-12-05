/**
 * L1 执行回执的一键撤销：按撤销信息以撤销人的当前身份（实时权限）恢复原状。
 * 文档类撤销经协同服务写入，不能放在数据库事务里（external）；其余在网关事务内执行。
 * 撤销前校验目标仍是执行后的状态：执行后又被他人修改时拒绝撤销，避免覆盖后续修改。
 */
import * as docs from "@/lib/docs/service";
import * as inbox from "@/lib/inbox/service";
import * as cal from "@/lib/oa/calendar-service";
import * as pms from "@/lib/pms/service";
import { actorOf, ToolDenied } from "./domains/common";
import { taskMatches } from "./domains/pms";
import type { ActionContext, UndoSpec } from "./types";

export function isExternalUndo(spec: UndoSpec): boolean {
  return spec.type === "doc_version" || spec.type === "doc_trash";
}

/** 执行撤销，返回给用户看的结果说明 */
export async function applyUndo(ctx: ActionContext, spec: UndoSpec): Promise<string> {
  const { client, user } = ctx;
  switch (spec.type) {
    case "doc_version":
      await docs.restoreDocVersion(client, user, spec.versionId);
      return "文档已恢复到修订前的版本";
    case "doc_trash":
      await docs.trashDocument(client, user, spec.documentId);
      await (await import("@/lib/docs/collab-client")).broadcastToDoc(user.id, spec.documentId, { type: "trashed" });
      return "新建的文档已移入回收站";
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
      const att = await client.eventAttendee.findUnique({ where: { eventId_userId: { eventId: spec.eventId, userId: user.id } } });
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
  }
}
