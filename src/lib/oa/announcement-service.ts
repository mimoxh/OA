/**
 * OA 公告业务服务（不依赖 next/*，参数传入 DbClient）：公告页的 Server Action 与 AI 动作网关共用同一份校验、
 * 全员站内通知与审计。公告没有草稿态：一经保存即对全体成员可见，因此 AI 发布 / 更新公告一律按 L3 强确认处理。
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { parseInput } from "@/lib/oa/validate";
import { audit, notify } from "@/lib/services/notify";

export const announcementSchema = z.object({
  id: z.string().optional(),
  title: z.string().trim().min(1, "请填写公告标题").max(100, "标题不能超过 100 字"),
  content: z.string().trim().min(1, "请填写公告内容").max(20000, "内容过长"),
  category: z.string().trim().min(1, "请选择分类").max(20, "分类不能超过 20 字"),
  pinned: z.boolean(),
  notifyAll: z.boolean(),
});

export type AnnouncementInput = z.input<typeof announcementSchema>;

/** 站内通知的摘要：去掉 Markdown 标记 */
export const announcementExcerpt = (content: string, n = 100) => content.replace(/[#>*`\-]/g, "").replace(/\s+/g, " ").trim().slice(0, n);

/** 接收全员通知的人：在职真人成员 */
export const announcementAudience = (client: DbClient) => client.user.findMany({ where: { active: true, isBot: false }, select: { id: true } });

/** 发布或更新公告（调用方负责 oa:announcement 权限与事务）；notifyAll 时给全体在职成员发站内通知 */
export async function saveAnnouncement(client: DbClient, user: { id: string; name: string }, input: AnnouncementInput): Promise<{ id: string; created: boolean; notified: number }> {
  const v = parseInput(announcementSchema, input);
  const data = { title: v.title, content: v.content, category: v.category, pinned: v.pinned };
  const created = !v.id;
  if (v.id && !(await client.announcement.findUnique({ where: { id: v.id }, select: { id: true } }))) throw new Error("公告不存在");
  const a = v.id
    ? await client.announcement.update({ where: { id: v.id }, data })
    : await client.announcement.create({ data: { ...data, authorId: user.id, reads: { create: { userId: user.id } } } });
  let notified = 0;
  if (v.notifyAll) {
    const users = (await announcementAudience(client)).filter((u) => u.id !== user.id);
    notified = users.length;
    await notify(client, {
      userIds: users.map((u) => u.id),
      actorId: user.id,
      type: "announcement",
      title: created ? `${user.name} 发布了公告「${a.title}」` : `公告「${a.title}」已更新`,
      body: announcementExcerpt(v.content),
      link: `/oa/announcements/${a.id}`,
    });
  }
  await audit(client, { entityType: "announcement", entityId: a.id, action: created ? "create" : "update", userId: user.id });
  return { id: a.id, created, notified };
}

export type AnnouncementListOptions = { keyword?: string | null; category?: string | null; unreadOnly?: boolean; limit?: number };

/** 公告列表（置顶优先，按发布时间倒序），附本人是否已读与已读人数 */
export async function listAnnouncements(client: DbClient, userId: string, opts: AnnouncementListOptions = {}) {
  const q = opts.keyword?.trim();
  const where: Prisma.AnnouncementWhereInput = {
    AND: [
      q ? { OR: [{ title: { contains: q } }, { content: { contains: q } }] } : {},
      opts.category ? { category: opts.category } : {},
      opts.unreadOnly ? { reads: { none: { userId } } } : {},
    ],
  };
  const [total, rows] = await Promise.all([
    client.announcement.count({ where }),
    client.announcement.findMany({
      where,
      orderBy: [{ pinned: "desc" }, { publishedAt: "desc" }],
      take: Math.min(50, Math.max(1, opts.limit ?? 10)),
      include: { author: { select: { name: true } }, reads: { where: { userId }, select: { id: true } }, _count: { select: { reads: true } } },
    }),
  ]);
  return { total, rows };
}
