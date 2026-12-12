import type { NextRequest } from "next/server";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import {
  assertOrcaPluginEnabled,
  hasPmsView,
  isPmsAppEnabled,
  orcaErrorResponse,
  OrcaPluginError,
} from "@/lib/orca/guard";
import { canSeeOaProject, resolveV3Access } from "@/lib/orca/v3/access";
import { resolveTaskCodes } from "@/lib/orca/v3/task-mentions";
import { getTaskHref } from "@/lib/pms/links";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { maskHiddenTaskAssignees } from "@/lib/orca/bot-identity";
import { taskCode, taskSearchWhere } from "@/lib/pms/task-project";

export const dynamic = "force-dynamic";

/**
 * `#任务` 选择器与任务编号预览（返回纯 OA 任务字段；无权与不存在返回完全相同结果，零探测泄露）。
 */
export async function GET(req: NextRequest) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");

    if (!hasPmsView(user) || !(await isPmsAppEnabled(db))) {
      return Response.json({ tasks: [] }, { headers: { "Cache-Control": "no-store" } });
    }

    const sp = req.nextUrl.searchParams;
    const projectId = sp.get("projectId")?.trim() || null;
    const q = sp.get("q")?.trim().slice(0, 120) || "";
    const codes = sp.get("codes")?.trim().slice(0, 400) || "";
    const rawLimit = Number(sp.get("limit") || "20");
    const limit = Math.max(1, Math.min(30, Number.isFinite(rawLimit) ? rawLimit : 20));

    const access = await resolveV3Access(db, user);
    // 项目不存在或当前用户不可见：返回完全相同的空列表，绝不给探测信号
    if (projectId && !canSeeOaProject(access, projectId)) {
      return Response.json({ tasks: [] }, { headers: { "Cache-Control": "no-store" } });
    }

    if (codes) {
      const matches = await resolveTaskCodes(db, user, codes, projectId ? { projectIds: [projectId] } : {});
      if (matches.length === 0) {
        return Response.json({ tasks: [] }, { headers: { "Cache-Control": "no-store" } });
      }
      const rows = await db.task.findMany({
        where: { id: { in: matches.map((m) => m.taskId) } },
        select: {
          id: true,
          no: true,
          title: true,
          status: true,
          priority: true,
          projectId: true,
          assigneeId: true,
          assignee: { select: { name: true } },
          project: { select: { code: true } },
        },
      });
      const byId = new Map((await maskHiddenTaskAssignees(db, user, rows)).map((r) => [r.id, r]));
      const tasks = matches
        .map((m) => byId.get(m.taskId))
        .filter((r): r is NonNullable<typeof r> => !!r)
        .map((t) => ({
          id: t.id,
          code: taskCode(t),
          title: t.title,
          status: t.status,
          priority: t.priority,
          projectId: t.projectId,
          projectCode: t.project?.code ?? null,
          assigneeName: t.assignee?.name ?? null,
          href: getTaskHref({ id: t.id, projectId: t.projectId }),
        }));
      return Response.json({ tasks }, { headers: { "Cache-Control": "no-store" } });
    }

    const visibleWhere = await taskVisibleWhere(db, user);
    const clauses: Prisma.TaskWhereInput[] = [visibleWhere];
    if (projectId) clauses.push({ projectId });
    if (q) {
      clauses.push(taskSearchWhere(q));
    } else {
      clauses.push({ status: { in: ["TODO", "IN_PROGRESS", "REVIEW"] } });
    }

    const rows = await db.task.findMany({
      where: { AND: clauses },
      select: {
        id: true,
        no: true,
        title: true,
        status: true,
        priority: true,
        projectId: true,
        assigneeId: true,
        assignee: { select: { name: true } },
        project: { select: { code: true } },
      },
      orderBy: [{ updatedAt: "desc" }],
      take: limit,
    });

    const tasks = (await maskHiddenTaskAssignees(db, user, rows))
      .filter((t) => !t.projectId || canSeeOaProject(access, t.projectId))
      .map((t) => ({
        id: t.id,
        code: taskCode(t),
        title: t.title,
        status: t.status,
        priority: t.priority,
        projectId: t.projectId,
        projectCode: t.project?.code ?? null,
        assigneeName: t.assignee?.name ?? null,
        href: getTaskHref({ id: t.id, projectId: t.projectId }),
      }));

    return Response.json({ tasks }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
