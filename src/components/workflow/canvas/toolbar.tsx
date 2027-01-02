"use client";

import type { ReactNode } from "react";
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  ClipboardPaste,
  Copy,
  Maximize,
  Minus,
  Network,
  Plus,
  Redo2,
  Sparkles,
  SquareDashedMousePointer,
  Trash2,
  Undo2,
} from "lucide-react";
import { Panel, useReactFlow, useViewport } from "@xyflow/react";
import { Button, IconButton } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import { alignNodes, distributeNodes, outermost, type AlignMode } from "@/lib/workflow/editor/operations";
import { useDefinition, useEditor, useEditorState, useSelection } from "./context";

/** 顶部多留一些，不被工具栏盖住 */
export const FIT_VIEW = { padding: { top: "72px", x: "32px", bottom: "32px" }, maxZoom: 1 } as const;

const ALIGN: { mode: AlignMode; label: string; icon: ReactNode }[] = [
  { mode: "left", label: "左对齐", icon: <AlignStartVertical /> },
  { mode: "center", label: "水平居中", icon: <AlignCenterVertical /> },
  { mode: "right", label: "右对齐", icon: <AlignEndVertical /> },
  { mode: "top", label: "顶部对齐", icon: <AlignStartHorizontal /> },
  { mode: "middle", label: "垂直居中", icon: <AlignCenterHorizontal /> },
  { mode: "bottom", label: "底部对齐", icon: <AlignEndHorizontal /> },
];

function Tool({ label, shortcut, children, ...props }: { label: string; shortcut?: string; children: ReactNode; disabled?: boolean; onClick: () => void; "aria-pressed"?: boolean }) {
  return (
    <IconButton size="md" title={shortcut ? `${label}（${shortcut}）` : label} aria-label={label} className={cn("[&>svg]:size-4", props["aria-pressed"] && "bg-active text-ink")} {...props}>
      {children}
    </IconButton>
  );
}
const Divider = () => <span className="mx-1 h-5 w-px bg-line" aria-hidden />;

export function CanvasToolbar({ boxSelect, onBoxSelect }: { boxSelect: boolean; onBoxSelect: (on: boolean) => void }) {
  const { store, canEdit, canPaste, commands } = useEditor();
  const flow = useReactFlow();
  const { zoom } = useViewport();
  const definition = useDefinition();
  const selection = useSelection();
  const canUndo = useEditorState((s) => s.history.past.length > 0);
  const canRedo = useEditorState((s) => s.history.future.length > 0);
  const roots = outermost(definition, selection.nodes).length;
  // 画布窄时工具栏折行（两侧外边距共 30px），不被画布裁掉
  return (
    <Panel position="top-center" className="flex w-max max-w-[calc(100%-30px)] flex-wrap items-center justify-center gap-0.5 rounded-[10px] border border-line bg-canvas p-1 shadow-pop" role="toolbar" aria-label="画布工具">
      {canEdit && (
        <>
          <Button variant="ghost" size="sm" onClick={commands.generate} data-workflow-generate>
            <Sparkles className="size-3.5" />
            AI 生成
          </Button>
          <Divider />
          <Tool label="撤销" shortcut="Ctrl+Z" disabled={!canUndo} onClick={store.undo}>
            <Undo2 />
          </Tool>
          <Tool label="重做" shortcut="Ctrl+Shift+Z" disabled={!canRedo} onClick={store.redo}>
            <Redo2 />
          </Tool>
          <Divider />
          <Tool label="复制" shortcut="Ctrl+C" disabled={!selection.nodes.size} onClick={commands.copy}>
            <Copy />
          </Tool>
          <Tool label="粘贴" shortcut="Ctrl+V" disabled={!canPaste} onClick={commands.paste}>
            <ClipboardPaste />
          </Tool>
          <Tool label="删除" shortcut="Delete" disabled={!selection.nodes.size && !selection.edges.size} onClick={() => commands.remove()}>
            <Trash2 />
          </Tool>
          <Divider />
          <Menu>
            <MenuTrigger asChild>
              <IconButton size="md" title="对齐与分布（先选中两个以上节点）" aria-label="对齐与分布" disabled={roots < 2}>
                <AlignStartVertical className="size-4" />
              </IconButton>
            </MenuTrigger>
            <MenuContent align="center" className="min-w-40">
              {ALIGN.map(({ mode, label, icon }) => (
                <MenuItem key={mode} icon={icon} onSelect={() => store.commit(alignNodes(store.definition, store.getState().selection.nodes, mode))}>
                  {label}
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem icon={<AlignHorizontalDistributeCenter />} disabled={roots < 3} onSelect={() => store.commit(distributeNodes(store.definition, store.getState().selection.nodes, "horizontal"))}>
                水平等距
              </MenuItem>
              <MenuItem icon={<AlignVerticalDistributeCenter />} disabled={roots < 3} onSelect={() => store.commit(distributeNodes(store.definition, store.getState().selection.nodes, "vertical"))}>
                垂直等距
              </MenuItem>
            </MenuContent>
          </Menu>
          <Tool label="自动布局" onClick={commands.layout}>
            <Network />
          </Tool>
          <Divider />
        </>
      )}
      <Tool label="框选" shortcut="按住 Shift 拖动" aria-pressed={boxSelect} onClick={() => onBoxSelect(!boxSelect)}>
        <SquareDashedMousePointer />
      </Tool>
      <Tool label="缩小" onClick={() => void flow.zoomOut()}>
        <Minus />
      </Tool>
      <button type="button" className="oa-btn-ghost h-8 w-12 rounded-[7px] font-mono text-[12.5px] text-ink-2" title="恢复到 100%" aria-label={`缩放 ${Math.round(zoom * 100)}%，恢复到 100%`} onClick={() => void flow.zoomTo(1)}>
        {Math.round(zoom * 100)}%
      </button>
      <Tool label="放大" onClick={() => void flow.zoomIn()}>
        <Plus />
      </Tool>
      <Tool label="适应画布" onClick={() => void flow.fitView(FIT_VIEW)}>
        <Maximize />
      </Tool>
    </Panel>
  );
}
