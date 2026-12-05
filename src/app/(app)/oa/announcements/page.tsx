import { Plus } from "lucide-react";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { ANNOUNCEMENT_CATEGORIES } from "@/lib/oa/types";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { FilterPills, SearchInput } from "@/components/ui/common";
import { AnnouncementDialog } from "./announcement-dialog";
import { AnnouncementList, type AnnouncementListItem } from "./announcement-list";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

function excerpt(s: string) {
  return s.replace(/[#>*`]/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim().slice(0, 120);
}

export default async function AnnouncementsPage({ searchParams }: PageProps<"/oa/announcements">) {
  const user = await requireUser();
  const sp = await searchParams;
  const q = str(sp.q).trim();
  const category = str(sp.category);
  const unreadOnly = str(sp.status) === "unread";
  const where: Prisma.AnnouncementWhereInput = {
    AND: [
      q ? { OR: [{ title: { contains: q } }, { content: { contains: q } }] } : {},
      category ? { category } : {},
      unreadOnly ? { reads: { none: { userId: user.id } } } : {},
    ],
  };
  const [rows, totalUsers, unreadCount, categoryRows] = await Promise.all([
    db.announcement.findMany({
      where,
      orderBy: [{ pinned: "desc" }, { publishedAt: "desc" }],
      include: {
        author: { select: { name: true, avatarColor: true } },
        reads: { where: { userId: user.id }, select: { id: true } },
        _count: { select: { reads: true } },
      },
      take: 200,
    }),
    db.user.count({ where: { active: true, isBot: false } }),
    db.announcement.count({ where: { reads: { none: { userId: user.id } } } }),
    db.announcement.groupBy({ by: ["category"], _count: { _all: true } }),
  ]);
  const categories = [...new Set([...ANNOUNCEMENT_CATEGORIES, ...categoryRows.map((c) => c.category)])].filter((c) =>
    categoryRows.some((r) => r.category === c),
  );
  const editable = can(user, "oa:announcement");
  const listItems: AnnouncementListItem[] = rows.map((a) => ({
    id: a.id,
    title: a.title,
    content: a.content,
    excerpt: excerpt(a.content),
    category: a.category,
    pinned: a.pinned,
    read: a.reads.length > 0,
    publishedAt: a.publishedAt.toISOString(),
    readCount: a._count.reads,
    author: a.author,
  }));

  return (
    <>
      <TopBar
        crumbs={[{ label: "OA 办公", href: "/oa" }, { label: "公告通知" }]}
        actions={
          editable ? (
            <AnnouncementDialog>
              <Button variant="primary" className="max-md:hidden">
                <Plus className="size-3.5" />
                发布公告
              </Button>
            </AnnouncementDialog>
          ) : undefined
        }
      />
      <Page>
        <PageHeader icon="📢" title="公告通知" description={unreadCount ? `你有 ${unreadCount} 条未读公告` : "公司动态、制度与通知"} />
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <SearchInput placeholder="搜索公告…" />
          <FilterPills param="category" options={categories.map((c) => ({ value: c, label: c, count: categoryRows.find((r) => r.category === c)?._count._all }))} />
          <div className="ml-auto max-md:ml-0">
            <FilterPills param="status" options={[{ value: "unread", label: "仅未读", count: unreadCount }]} />
          </div>
        </div>
        {rows.length === 0 ? (
          <EmptyState icon="📭" title={q || category || unreadOnly ? "没有符合条件的公告" : "还没有公告"} description={editable ? "点击右上角「发布公告」通知全体成员" : undefined} />
        ) : (
          <AnnouncementList rows={listItems} totalUsers={totalUsers} editable={editable} />
        )}
      </Page>
    </>
  );
}
