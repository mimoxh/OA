import Link from "next/link";
import { BookOpen, FileText, GitFork, Star } from "lucide-react";
import { db } from "@/lib/db";
import { can, requirePermission } from "@/lib/auth/dal";
import { EmptyState, Page, PageHeader, Section, TopBar } from "@/components/ui/page";
import { formatDateTime, formatRelative } from "@/lib/format";
import { spaceAccess } from "@/lib/docs/access";
import { listVisibleSpaces } from "@/lib/docs/queries";
import { DocCard } from "@/components/docs/doc-card";
import { DocHomeFavoriteRow, DocHomeSpaceCard } from "@/components/docs/docs-home-items";
import { NewSpaceButton } from "@/components/docs/buttons";
import { CreateDocMenu } from "@/components/docs/create-doc-menu";
import { UploadDocsButton } from "@/components/docs/upload-dialog";
import { SpaceHome } from "./space-home";
import { RegisterPageContext } from "@/components/ai-studio/page-context";

const cardSelect = {
  id: true,
  kind: true,
  spaceId: true,
  parentId: true,
  title: true,
  icon: true,
  cover: true,
  text: true,
  updatedAt: true,
  space: { select: { name: true, icon: true } },
  updatedBy: { select: { name: true, avatarColor: true } },
} as const;

export default async function DocsHomePage({ searchParams }: PageProps<"/docs">) {
  const user = await requirePermission("docs:view");
  const sp = await searchParams;
  const spaceId = typeof sp.space === "string" ? sp.space : null;
  if (spaceId) {
    return (
      <>
        <RegisterPageContext entityType="space" entityId={spaceId} />
        <SpaceHome user={user} spaceId={spaceId} settings={sp.settings === "1"} />
      </>
    );
  }

  const spaces = await listVisibleSpaces(user);
  const spaceIds = spaces.map((s) => s.id);
  const live = { deletedAt: null, isTemplate: false, kind: { not: "row" }, spaceId: { in: spaceIds } };
  const [recent, favorites, counts, navDocs] = await Promise.all([
    db.document.findMany({ where: live, orderBy: { updatedAt: "desc" }, take: 9, select: cardSelect }),
    db.documentFavorite.findMany({
      where: { userId: user.id, document: live },
      orderBy: { createdAt: "desc" },
      select: { document: { select: cardSelect } },
    }),
    db.document.groupBy({ by: ["spaceId"], where: live, _count: { _all: true } }),
    db.document.findMany({
      where: live,
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, title: true, icon: true, parentId: true, spaceId: true, kind: true },
    }),
  ]);
  const countBy = new Map(counts.map((c) => [c.spaceId, c._count._all]));
  const canEditBySpace = new Map(spaces.map((s) => [s.id, spaceAccess(s, user).canEdit]));
  const favoriteSet = new Set(favorites.map((f) => f.document.id));
  const moveSpaces = spaces.map((s) => ({
    id: s.id,
    name: s.name,
    icon: s.icon,
    canEdit: canEditBySpace.get(s.id) ?? false,
  }));
  const editableSpace = spaces.find((s) => canEditBySpace.get(s.id));
  const editableSpaceLabel = editableSpace ? `${editableSpace.icon} ${editableSpace.name}` : undefined;
  const canCreateSpace = can(user, "docs:space_create");

  return (
    <>
      <RegisterPageContext entityType="docs_home" />
      <TopBar
        crumbs={[{ label: "文档" }]}
        mobileActions={
          editableSpace ? (
            <CreateDocMenu
              spaceId={editableSpace.id}
              uploadLabel={editableSpaceLabel}
              triggerKind="docs-home-topbar-mobile"
              align="end"
            />
          ) : undefined
        }
        mobileMore={
          <>
            <Link href="/docs/graph">
              <GitFork className="size-4" />
              关系图
            </Link>
            {canCreateSpace && <NewSpaceButton />}
          </>
        }
        actions={
          <>
            <Link
              href="/docs/graph"
              className="oa-btn-keycap inline-flex h-[33px] items-center gap-1.5 rounded-[7px] px-3 text-[13px] font-medium text-ink-2 hover:text-ink"
            >
              <GitFork className="size-3.5" />
              关系图
            </Link>
            {canCreateSpace && <NewSpaceButton />}
            {editableSpace && (
              <CreateDocMenu
                spaceId={editableSpace.id}
                uploadLabel={editableSpaceLabel}
                triggerKind="docs-home-topbar"
                align="end"
              />
            )}
          </>
        }
      />
      <Page>
        <PageHeader icon={<BookOpen />} title="云文档" description="团队知识库：实时协同写作、多维表格与结构化经验沉淀" />

        <Section
          title="最近编辑"
          actions={editableSpace ? <UploadDocsButton target={{ spaceId: editableSpace.id, parentId: null, label: editableSpaceLabel }} variant="ghost" /> : undefined}
        >
          {recent.length === 0 ? (
            <EmptyState
              icon={<FileText />}
              title="还没有文档"
              description={editableSpace ? "新建第一个页面、多维表格、白板，或上传导入文件" : "在左侧空间中查看文档"}
              action={
                editableSpace ? (
                  <CreateDocMenu
                    spaceId={editableSpace.id}
                    uploadLabel={editableSpaceLabel}
                    triggerKind="docs-home-empty"
                    align="center"
                  />
                ) : undefined
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {recent.map((d) => (
                <DocCard
                  key={d.id}
                  doc={d}
                  canEdit={canEditBySpace.get(d.spaceId) ?? false}
                  favorite={favoriteSet.has(d.id)}
                  updatedRelative={formatRelative(d.updatedAt)}
                  updatedDateTime={formatDateTime(d.updatedAt)}
                  moveSpaces={moveSpaces}
                  moveDocs={navDocs}
                />
              ))}
            </div>
          )}
        </Section>

        <Section title="我的收藏">
          {favorites.length === 0 ? (
            <div className="flex items-center gap-2 rounded-[10px] border border-dashed border-line-strong bg-panel-soft/40 px-4 py-5 text-[13.5px] text-ink-3">
              <Star className="size-4 text-ink-4" />
              在文档右上角点击星标即可收藏，方便快速访问
            </div>
          ) : (
            <div className="divide-y divide-line border-y border-line">
              {favorites.map(({ document: d }) => (
                <DocHomeFavoriteRow
                  key={d.id}
                  doc={{ id: d.id, title: d.title, icon: d.icon, kind: d.kind, spaceId: d.spaceId, parentId: d.parentId }}
                  spaceName={d.space.name}
                  spaceIcon={d.space.icon}
                  updatedRelative={formatRelative(d.updatedAt)}
                  canEdit={canEditBySpace.get(d.spaceId) ?? false}
                  moveSpaces={moveSpaces}
                  moveDocs={navDocs}
                />
              ))}
            </div>
          )}
        </Section>

        <Section title="空间">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {spaces.map((s) => (
              <DocHomeSpaceCard
                key={s.id}
                space={{ id: s.id, name: s.name, icon: s.icon, canEdit: canEditBySpace.get(s.id) ?? false }}
                description={s.description}
                visibility={s.visibility}
                personal={!!s.ownerId}
                pageCount={countBy.get(s.id) ?? 0}
                memberCount={s.members.length}
              />
            ))}
          </div>
        </Section>
      </Page>
    </>
  );
}
