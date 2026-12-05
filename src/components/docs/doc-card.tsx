"use client";

import Link from "next/link";
import { Avatar } from "@/components/ui/avatar";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { formatDateTime, formatRelative } from "@/lib/format";
import { coverStyle } from "@/lib/docs/constants";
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
  const cover = coverStyle(doc.cover);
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
          className="group relative flex flex-col overflow-hidden rounded-lg border border-line bg-white transition-shadow hover:shadow-card"
        >
          <div className="absolute right-2 top-2 z-10">
            <DocItemMoreButton
              title={doc.title || "无标题"}
              getItems={getItems}
              className="flex size-7 items-center justify-center rounded-md bg-white/85 text-ink-2 opacity-0 shadow-2xs backdrop-blur-xs transition-opacity hover:bg-white hover:text-ink group-hover:opacity-100 data-[state=open]:opacity-100 max-md:opacity-100"
            />
          </div>
          <Link href={`/docs/${doc.id}`} className="flex flex-1 flex-col">
            <div className="relative h-14 bg-sidebar" style={cover ? { background: cover } : undefined}>
              <span className="absolute -bottom-4 left-4 text-[28px] leading-none">
                {doc.icon || (doc.kind === "database" ? "🗃️" : "📄")}
              </span>
            </div>
            <div className="flex flex-1 flex-col px-4 pb-3 pt-6">
              <div className="truncate text-[15px] font-semibold text-ink group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-4">
                {doc.title || "无标题"}
              </div>
              <p className="mt-1 line-clamp-2 min-h-[2.5rem] text-[13px] leading-5 text-ink-2">
                {doc.text.slice(0, 160) || "空白页面"}
              </p>
              <div className="mt-3 flex items-center gap-1.5 text-xs text-ink-3">
                <span className="truncate">
                  {doc.space.icon} {doc.space.name}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-1" title={fullTime}>
                  {doc.updatedBy && <Avatar name={doc.updatedBy.name} color={doc.updatedBy.avatarColor} size={16} />}
                  {relLabel}
                </span>
              </div>
            </div>
          </Link>
        </div>
      </ContextMenuArea>
      {moveDialog}
    </>
  );
}
