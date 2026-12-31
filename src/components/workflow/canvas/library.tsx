"use client";

import { cn } from "@/lib/utils";
import { NODE_GROUPS } from "@/lib/workflow/editor/node-catalog";
import { addProblem } from "@/lib/workflow/editor/operations";
import { NodeIcon } from "../node-icon";
import { useDefinition, useEditor } from "./context";

/** 拖到画布时用的数据类型 */
export const NODE_DRAG_TYPE = "application/x-oa-workflow-node";

/** 左侧节点库：拖到画布，或点击 / 回车添加到选中节点旁边 */
export function NodeLibrary() {
  const { commands, options } = useEditor();
  const definition = useDefinition();
  return (
    <aside className="oa-context flex w-44 shrink-0 flex-col overflow-y-auto border-r border-line-chrome px-2 py-3" aria-label="节点库">
      {NODE_GROUPS.map((group) => (
        <section key={group.label} className="mb-3">
          <h2 className="mb-1 px-2 text-[12.5px] font-medium text-ink-3">{group.label}</h2>
          {group.kinds.map((kind) => {
            const problem = addProblem(definition, kind.type) ?? (kind.type === "sql" && !options.canUseSql ? "SQL 节点需要 workflow:manage 权限" : null);
            return (
              <button
                key={kind.type}
                type="button"
                data-node-kind={kind.type}
                // 用 aria-disabled 而不是 disabled：读屏和悬停仍能看到原因
                aria-disabled={!!problem}
                title={problem ?? `${kind.hint}。拖到画布，或点击添加`}
                draggable={!problem}
                onDragStart={(e) => {
                  e.dataTransfer.setData(NODE_DRAG_TYPE, kind.type);
                  e.dataTransfer.effectAllowed = "copy";
                }}
                onClick={() => !problem && commands.add(kind.type)}
                className={cn(
                  "flex h-8 w-full items-center gap-2 rounded-[7px] px-2 text-left text-[13.5px] focus-visible:outline-2 focus-visible:outline-ink/35",
                  problem ? "cursor-default text-ink-4" : "oa-row-hover cursor-grab text-ink",
                )}
              >
                <NodeIcon type={kind.type} className={cn("size-4 shrink-0", !problem && "text-ink-2")} />
                <span className="min-w-0 flex-1 truncate">{kind.label}</span>
              </button>
            );
          })}
        </section>
      ))}
    </aside>
  );
}
