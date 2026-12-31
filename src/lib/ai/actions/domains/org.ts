/**
 * 通讯录与收件箱域动作：查询部门树 / 搜索在职同事（合并本人设置的备注昵称，L0）；
 * 整理收件箱：查询为只读，标记已读为 L1（直接执行 + 回执卡，10 分钟内可一键恢复未读）。
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import * as inbox from "@/lib/inbox/service";
import { defineReadAction, defineWriteAction, type ActionContext } from "../types";
import { clip, iso, limitField, limitOf, names, ToolDenied } from "./common";

const always = () => true;

async function departmentTree(ctx: ActionContext) {
  const [depts, counts] = await Promise.all([
    ctx.client.department.findMany({ orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], take: 500, select: { id: true, name: true, parentId: true, manager: { select: { name: true } } } }),
    ctx.client.user.groupBy({ by: ["departmentId"], where: { active: true, isBot: false }, _count: { _all: true } }),
  ]);
  return { depts, count: (id: string | null) => counts.find((c) => c.departmentId === id)?._count._all ?? 0 };
}

function descendants(depts: { id: string; parentId: string | null }[], rootId: string): string[] {
  const out = [rootId];
  for (let i = 0; i < out.length; i++) for (const d of depts) if (d.parentId === out[i] && !out.includes(d.id)) out.push(d.id);
  return out;
}

const searchDirectory = defineReadAction({
  name: "org_search_directory",
  access: "read",
  schema: z
    .object({
      keyword: z.string().max(100).optional().describe("姓名 / 邮箱 / 职位 / 部门名称 / 我设置的备注；不填且不指定部门时返回部门树"),
      department: z.string().max(100).optional().describe("部门名称或 id：列出该部门（含下级部门）的成员"),
      limit: limitField(20),
    })
    .strict(),
  available: always,
  async run(ctx, input) {
    const kw = input.keyword?.trim();
    const { depts, count } = await departmentTree(ctx);
    if (!kw && !input.department) {
      const build = (parentId: string | null, depth: number): unknown[] =>
        depts
          .filter((d) => d.parentId === parentId)
          .map((d) => ({ id: d.id, name: d.name, manager: d.manager?.name ?? null, members: count(d.id), ...(depth < 4 ? { children: build(d.id, depth + 1) } : {}) }))
          .map((d) => ((d as { children?: unknown[] }).children?.length ? d : { ...d, children: undefined }));
      return { departments: build(null, 1), unassignedMembers: count(null) };
    }
    const and: Prisma.UserWhereInput[] = [{ active: true, isBot: false }];
    if (input.department) {
      const q = input.department.trim();
      const hit = depts.filter((d) => d.id === q || d.name === q);
      const fuzzy = hit.length ? hit : depts.filter((d) => d.name.includes(q));
      if (fuzzy.length !== 1) throw new ToolDenied(fuzzy.length ? `匹配到多个部门：${names(fuzzy.map((d) => d.name))}，请指定其中一个` : `没有找到部门「${q}」`);
      and.push({ departmentId: { in: descendants(depts, fuzzy[0].id) } });
    }
    if (kw) {
      const remarked = await ctx.client.contactRemark.findMany({ where: { ownerId: ctx.user.id, remark: { contains: kw } }, select: { targetId: true } });
      and.push({
        OR: [
          { name: { contains: kw } },
          { email: { contains: kw } },
          { title: { contains: kw } },
          { department: { name: { contains: kw } } },
          ...(remarked.length ? [{ id: { in: remarked.map((r) => r.targetId) } }] : []),
        ],
      });
    }
    const where = { AND: and };
    const [total, users] = await Promise.all([
      ctx.client.user.count({ where }),
      ctx.client.user.findMany({
        where,
        orderBy: { name: "asc" },
        take: limitOf(input.limit, 20),
        select: { id: true, name: true, email: true, title: true, department: { select: { name: true } } },
      }),
    ]);
    const remarks = users.length ? await ctx.client.contactRemark.findMany({ where: { ownerId: ctx.user.id, targetId: { in: users.map((u) => u.id) } }, select: { targetId: true, remark: true } }) : [];
    return {
      count: total,
      items: users.map((u) => ({
        id: u.id,
        name: u.name,
        ...(remarks.find((r) => r.targetId === u.id) ? { remark: remarks.find((r) => r.targetId === u.id)!.remark } : {}),
        email: u.email,
        title: u.title,
        department: u.department?.name ?? null,
        isMe: u.id === ctx.user.id,
      })),
    };
  },
});

const MAX_MARK = 200;

const triage = defineWriteAction({
  name: "inbox_triage_notifications",
  access: "write",
  schema: z
    .object({
      action: z.enum(["list", "mark_read"]).optional().describe("list 查询（默认，只读）/ mark_read 标记已读（直接执行，10 分钟内可撤销）"),
      ids: z.array(z.string().min(1).max(100)).max(MAX_MARK).optional().describe("mark_read：要标记的通知 id（来自 list）"),
      type: z.string().max(30).optional().describe("按类型过滤：mention / comment / approval / task / system / announcement / order / event / workflow"),
      unreadOnly: z.boolean().optional().describe("list：只看未读，默认 true"),
      all: z.boolean().optional().describe("mark_read：把（该类型的）全部未读标记为已读"),
      limit: limitField(20),
    })
    .strict(),
  available: always,
  guard: () => {},
  async prepare(ctx, input) {
    const userId = ctx.user.id;
    const type = input.type?.trim() || undefined;
    if ((input.action ?? "list") === "list") {
      const rows = await inbox.listNotifications(ctx.client, userId, { unreadOnly: input.unreadOnly ?? true, type, limit: limitOf(input.limit, 20) });
      const unread = await ctx.client.notification.count({ where: { userId, read: false, ...inbox.notificationTypeWhere(type) } });
      return {
        read: {
          unread,
          count: rows.length,
          items: rows.map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body ? clip(n.body, 160) : null, read: n.read, at: iso(n.createdAt), href: n.link })),
        },
      };
    }
    const where: Prisma.NotificationWhereInput = { userId, read: false, ...inbox.notificationTypeWhere(type) };
    if (input.ids?.length) where.id = { in: input.ids };
    else if (!input.all && !type) throw new ToolDenied("请提供要标记的通知 ids，或设置 all=true / type 标记一类通知");
    const rows = await ctx.client.notification.findMany({ where, orderBy: { createdAt: "desc" }, take: MAX_MARK, select: { id: true, title: true } });
    if (!rows.length) throw new ToolDenied("没有需要标记的未读通知");
    return {
      risk: "L1",
      payload: { ids: rows.map((r) => r.id) },
      preview: {
        title: `标记 ${rows.length} 条通知为已读`,
        summary: clip(rows.slice(0, 5).map((r) => r.title).join("；"), 200),
        fields: [{ label: "范围", value: input.ids?.length ? "指定通知" : type ? `类型：${type}` : "全部未读" }],
        href: "/inbox",
      },
      context: { entityType: "inbox", entityId: null },
    };
  },
  async execute(ctx, p: { ids: string[] }) {
    // 执行时再按本人 + 未读过滤：只记录真正被改为已读的通知，撤销时只恢复这些
    const still = await ctx.client.notification.findMany({ where: { id: { in: p.ids }, userId: ctx.user.id, read: false }, select: { id: true } });
    const ids = still.map((n) => n.id);
    if (!ids.length) throw new ToolDenied("这些通知已经是已读状态");
    await inbox.setNotificationsRead(ctx.client, ctx.user.id, ids, true);
    return { result: { title: `已将 ${ids.length} 条通知标记为已读`, href: "/inbox", data: { count: String(ids.length) } }, undo: { type: "notification_read", ids } };
  },
});

export const orgActions = [searchDirectory, triage];
