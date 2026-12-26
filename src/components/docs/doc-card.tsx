"use client";

import Link from "next/link";
import { File as FileIcon, FileText, Palette, Table2 } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { updateSpotlightCoords } from "@/components/ui/spotlight";
import { formatDateTime, formatRelative } from "@/lib/format";
import { DocItemMoreButton, useDocCardMenu } from "./docs-home-items";
import type { MoveTargetDoc, MoveTargetSpace } from "./move-doc-dialog";

export type DocCardData = {
  id: string;
  kind?: string;
  spaceId?: string;
  parentId?: string | null;
  title: string;
  icon: string | null;
  cover: string | null;
  text: string;
  updatedAt: Date | string;
  space: { name: string; icon: string };
  updatedBy: { name: string; avatarColor: string } | null;
};

function KindGlyph({ kind, icon }: { kind?: string; icon: string | null }) {
  if (icon) return <span className="text-[16px] leading-none">{icon}</span>;
  if (kind === "database") return <Table2 className="size-4 text-[var(--dot-teal)]" />;
  if (kind === "whiteboard") return <Palette className="size-4 text-[var(--dot-violet)]" />;
  if (kind === "file") return <FileIcon className="size-4 text-ink-3" />;
  return <FileText className="size-4 text-ink-3" />;
}

/** 知识库文档卡片：去除刺眼渐变顶条与毛玻璃，采用极简清透细线排布 + 光标追光微光边 */
export function DocCard({
  doc,
  canEdit = false,
  favorite = false,
  updatedRelative,
  updatedDateTime,
  moveSpaces,
  moveDocs,
}: {
  doc: DocCardData;
  canEdit?: boolean;
  favorite?: boolean;
  updatedRelative?: string;
  updatedDateTime?: string;
  moveSpaces?: readonly MoveTargetSpace[];
  moveDocs?: readonly MoveTargetDoc[];
}) {
  const targetDoc = {
    id: doc.id,
    title: doc.title,
    icon: doc.icon,
    kind: doc.kind ?? "page",
    spaceId: doc.spaceId ?? "",
    parentId: doc.parentId ?? null,
  };
  const { getItems, moveDialog } = useDocCardMenu({
    doc: targetDoc,
    canEdit,
    favorite,
    moveSpaces,
    moveDocs,
  });

  const relLabel = updatedRelative ?? formatRelative(doc.updatedAt);
  const fullTime = updatedDateTime ?? formatDateTime(doc.updatedAt);

  return (
    <>
      <ContextMenuArea asChild getItems={getItems} options={{ contentClassName: "w-48" }}>
        <div
          data-doc-card={doc.id}
          onPointerMove={updateSpotlightCoords}
          className="oa-spotlight group relative flex flex-col overflow-hidden rounded-[10px] border border-line bg-canvas p-4"
        >
          <div className="absolute right-2.5 top-2.5 z-10">
            <DocItemMoreButton
              title={doc.title || "无标题"}
              getItems={getItems}
              className="oa-btn-ghost flex size-7 items-center justify-center rounded-[7px] border border-transparent bg-canvas text-ink-3 opacity-0 transition-opacity hover:border-line hover:text-ink group-hover:opacity-100 data-[state=open]:opacity-100 max-md:opacity-100"
            />
          </div>
          <Link href={`/docs/${doc.id}`} className="flex flex-1 flex-col">
            <div className="flex items-center gap-2.5 pr-7">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-[7px] border border-line bg-panel-soft">
                <KindGlyph kind={doc.kind} icon={doc.icon} />
              </span>
              <div className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">
                {doc.title || "无标题"}
              </div>
            </div>
            <p className="mt-2.5 line-clamp-2 min-h-[2.6rem] text-[13px] leading-[1.6] text-ink-3">
              {doc.text.slice(0, 160) || "空白页面"}
            </p>
            <div className="mt-3.5 flex items-center gap-2 border-t border-line/70 pt-2.5 text-[12px] text-ink-3">
              <span className="truncate">{doc.space.name}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] tabular-nums text-ink-4" title={fullTime}>
                {doc.updatedBy && <Avatar name={doc.updatedBy.name} color={doc.updatedBy.avatarColor} size={16} />}
                <span>{relLabel}</span>
              </span>
            </div>
          </Link>
        </div>
      </ContextMenuArea>
      {moveDialog}
    </>
  );
}
