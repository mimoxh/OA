"use client";

import { useState, type ReactNode } from "react";
import { RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { deleteDocumentForever, emptyTrash, restoreDocument } from "@/app/(app)/docs/actions";
import { buildTrashRowMenuItems } from "./doc-menu-helpers";

export function TrashRow({
  id,
  title,
  childCount,
  canEdit,
  canPurge,
  children,
}: {
  id: string;
  title: string;
  childCount: number;
  canEdit: boolean;
  canPurge: boolean;
  children: ReactNode;
}) {
  const { run, pending } = useAction();
  const [purgeOpen, setPurgeOpen] = useState(false);

  const handleRestore = () => {
    void run(() => restoreDocument(id), { success: "页面已恢复" });
  };

  const handlePurgeConfirm = () =>
    run(() => deleteDocumentForever(id), {
      success: "已彻底删除",
      onSuccess: () => setPurgeOpen(false),
    });

  const getItems = () =>
    buildTrashRowMenuItems(
      { canEdit, canPurge },
      {
        onRestore: handleRestore,
        onPurge: () => setPurgeOpen(true),
      },
      {
        restore: <RotateCcw />,
        purge: <Trash2 />,
      },
    );

  return (
    <>
      <ContextMenuArea
        asChild
        getItems={getItems}
        options={{ disabled: !canEdit, contentClassName: "w-44" }}
      >
        <div
          data-trash-row={id}
          className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0 hover:bg-hover/40"
        >
          {children}
          {canEdit && (
            <div className="flex shrink-0 items-center gap-1">
              <Button size="sm" loading={pending} onClick={handleRestore}>
                {!pending && <RotateCcw className="size-3.5" />}
                恢复
              </Button>
              {canPurge && (
                <Button size="sm" variant="ghost" onClick={() => setPurgeOpen(true)}>
                  <Trash2 className="size-3.5" />
                  彻底删除
                </Button>
              )}
            </div>
          )}
        </div>
      </ContextMenuArea>

      {canEdit && canPurge && (
        <Dialog open={purgeOpen} onOpenChange={setPurgeOpen}>
          <DialogContent
            size="sm"
            title={`彻底删除「${title}」？`}
            description={
              childCount > 0
                ? `该页面及其 ${childCount} 个子页面将被永久删除，无法恢复。`
                : "该页面将被永久删除，无法恢复。"
            }
            footer={
              <>
                <Button onClick={() => setPurgeOpen(false)}>取消</Button>
                <Button variant="danger" loading={pending} onClick={() => void handlePurgeConfirm()}>
                  彻底删除
                </Button>
              </>
            }
          />
        </Dialog>
      )}
    </>
  );
}

export function TrashRowActions({ id, title, childCount, canPurge }: { id: string; title: string; childCount: number; canPurge: boolean }) {
  const { run, pending } = useAction();
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button size="sm" loading={pending} onClick={() => run(() => restoreDocument(id), { success: "页面已恢复" })}>
        {!pending && <RotateCcw className="size-3.5" />}
        恢复
      </Button>
      {canPurge && (
        <ConfirmButton
          size="sm"
          variant="ghost"
          danger
          title={`彻底删除「${title}」？`}
          description={childCount > 0 ? `该页面及其 ${childCount} 个子页面将被永久删除，无法恢复。` : "该页面将被永久删除，无法恢复。"}
          confirmText="彻底删除"
          onConfirm={() => run(() => deleteDocumentForever(id), { success: "已彻底删除" })}
        >
          <Trash2 className="size-3.5" />
          彻底删除
        </ConfirmButton>
      )}
    </div>
  );
}

export function EmptyTrashButton({ count }: { count: number }) {
  const { run } = useAction();
  return (
    <ConfirmButton
      variant="ghost"
      danger
      title="清空回收站？"
      description={`回收站中你有权限管理的页面（共 ${count} 个以内）将被永久删除，无法恢复。`}
      confirmText="清空"
      onConfirm={() => run(() => emptyTrash(), { success: "回收站已清空" })}
    >
      <Trash2 className="size-3.5" />
      清空回收站
    </ConfirmButton>
  );
}
