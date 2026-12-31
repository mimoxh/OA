"use client";

import dynamic from "next/dynamic";
import { useState, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import type { StartField } from "./run-input-form";
import type { EditorOptions, WorkflowStatus } from "@/lib/workflow/definitions-shared";

export type WorkflowEditorProps = {
  workflow: {
    id: string;
    name: string;
    status: WorkflowStatus;
    canManageMembers: boolean;
    canPublish: boolean;
    /** 能否启停触发 */
    canToggle: boolean;
    /** 手动运行当前版本要填的内容；不能运行时为 null */
    runFields: readonly StartField[] | null;
    /** 当前生效的版本号 */
    publishedVersion: number | null;
    /** 审批中的版本，同时最多一个 */
    pendingVersion: { version: number; approvalId: string | null } | null;
  };
  /** 打开页面时服务端的草稿与修订号 */
  definition: WorkflowDefinition;
  draftRevision: number;
  /** 为 false 时能看不能改；保存仍由服务端校验 */
  canEdit: boolean;
  options: EditorOptions;
};

const Loading = () => (
  <div className="flex h-full items-center justify-center" role="status">
    <Loader2 className="size-5 animate-spin text-ink-3" aria-label="正在打开编辑器" />
  </div>
);

/** 画布库只在这里按需加载，不进入任何页面的入口 JS */
const Canvas = dynamic(() => import("./canvas/editor"), { ssr: false, loading: Loading });

const never = () => () => {};

/** 桌面编辑器。手机布局不加载画布；加载过之后窗口变窄只是隐藏，不丢没保存的改动 */
export function WorkflowEditor(props: WorkflowEditorProps) {
  const mobile = useIsMobileLayout();
  const hydrated = useSyncExternalStore(never, () => true, () => false);
  const [opened, setOpened] = useState(false);
  if (hydrated && !mobile && !opened) setOpened(true);
  return <div className="min-h-0 flex-1 max-md:hidden">{opened ? <Canvas {...props} /> : <Loading />}</div>;
}
