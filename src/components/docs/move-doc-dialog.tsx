"use client";

import { useMemo, useState } from "react";
import { Check, FolderInput, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import { moveDocument } from "@/app/(app)/docs/actions";
import {
  buildMoveTargetGroups,
  isSameMoveLocation,
  type MoveTargetDoc,
  type MoveTargetSpace,
} from "./move-doc-helpers";

export type { MoveTargetDoc, MoveTargetSpace };

export function MoveDocDialog({
  open,
  onOpenChange,
  doc,
  spaces,
  docs,
  onMoved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  doc: MoveTargetDoc | null;
  spaces: readonly MoveTargetSpace[];
  docs: readonly MoveTargetDoc[];
  onMoved?: (spaceId: string, parentId: string | null) => void;
}) {
  return (
    <Dialog open={open && !!doc} onOpenChange={onOpenChange}>
      {open && doc && (
        <MoveDocDialogBody
          key={doc.id}
          doc={doc}
          spaces={spaces}
          docs={docs}
          onClose={() => onOpenChange(false)}
          onMoved={onMoved}
        />
      )}
    </Dialog>
  );
}

function MoveDocDialogBody({
  doc,
  spaces,
  docs,
  onClose,
  onMoved,
}: {
  doc: MoveTargetDoc;
  spaces: readonly MoveTargetSpace[];
  docs: readonly MoveTargetDoc[];
  onClose: () => void;
  onMoved?: (spaceId: string, parentId: string | null) => void;
}) {
  const { run, pending } = useAction();
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<{ spaceId: string; parentId: string | null }>({
    spaceId: doc.spaceId,
    parentId: doc.parentId ?? null,
  });

  const groups = useMemo(
    () => buildMoveTargetGroups(doc.id, spaces, docs, query),
    [doc.id, spaces, docs, query],
  );

  const unchanged = isSameMoveLocation(doc, target.spaceId, target.parentId);
  const targetSpaceValid = spaces.some((s) => s.id === target.spaceId && s.canEdit);

  const submit = () => {
    if (unchanged || !targetSpaceValid) return;
    run(
      () =>
        target.parentId
          ? moveDocument({
              id: doc.id,
              targetId: target.parentId,
              spaceId: target.spaceId,
              position: "inside",
            })
          : moveDocument({
              id: doc.id,
              spaceId: target.spaceId,
              position: "end",
            }),
      {
        success: "已移动页面",
        onSuccess: () => {
          onMoved?.(target.spaceId, target.parentId);
          onClose();
        },
      },
    );
  };

  return (
    <DialogContent
      size="md"
      title={`移动「${doc.title || "无标题"}」`}
      description="选择有编辑权限的目标空间或父页面（不可移至自身或子页面下）"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={pending} disabled={unchanged || !targetSpaceValid} onClick={submit}>
            <FolderInput className="size-3.5" />
            移动到此处
          </Button>
        </>
      }
    >
      <div className="space-y-3 pb-1">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索目标空间或父页面…" data-form-ignore
            className="h-8 w-full rounded-md border border-line-strong bg-canvas pl-8 pr-2.5 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
          />
        </div>

        <div className="max-h-72 overflow-y-auto rounded-md border border-line" data-move-doc-tree="" data-form-value={`${target.spaceId}:${target.parentId ?? ""}`}>
          {groups.length === 0 ? (
            <div className="py-8 text-center text-xs text-ink-3">没有可移动到的目标位置</div>
          ) : (
            <div className="divide-y divide-line/60">
              {groups.map(({ space, pages }) => {
                const spaceSelected = target.spaceId === space.id && target.parentId === null;
                const spaceCurrent = isSameMoveLocation(doc, space.id, null);
                return (
                  <div key={space.id} className="p-1.5">
                    <button
                      type="button"
                      data-move-space-root={space.id}
                      onClick={() => setTarget({ spaceId: space.id, parentId: null })}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors duration-instant",
                        spaceSelected ? "bg-accent-soft font-medium text-accent" : "font-medium text-ink hover:bg-hover",
                      )}
                    >
                      <span className="shrink-0 text-base leading-none">{space.icon}</span>
                      <span className="min-w-0 flex-1 truncate">{space.name}</span>
                      <span className="shrink-0 text-[11px] text-ink-3">空间根目录</span>
                      {spaceCurrent && (
                        <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-[10px] text-ink-3">当前位置</span>
                      )}
                      {spaceSelected && <Check className="size-4 shrink-0 text-accent" />}
                    </button>

                    {pages.length > 0 && (
                      <div className="mt-0.5 space-y-0.5">
                        {pages.map((p) => {
                          const selected = target.spaceId === space.id && target.parentId === p.id;
                          const current = isSameMoveLocation(doc, space.id, p.id);
                          return (
                            <button
                              key={p.id}
                              type="button"
                              data-move-parent={p.id}
                              onClick={() => setTarget({ spaceId: space.id, parentId: p.id })}
                              style={{ paddingLeft: `${16 + Math.min(p.depth, 6) * 16}px` }}
                              className={cn(
                                "flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[13px] transition-colors duration-instant",
                                selected ? "bg-accent-soft font-medium text-accent" : "text-ink-2 hover:bg-hover hover:text-ink",
                              )}
                            >
                              <span className="shrink-0 text-sm leading-none">{p.icon || "📄"}</span>
                              <span className="min-w-0 flex-1 truncate">{p.title}</span>
                              {current && (
                                <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-[10px] text-ink-3">当前位置</span>
                              )}
                              {selected && <Check className="size-3.5 shrink-0 text-accent" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </DialogContent>
  );
}
