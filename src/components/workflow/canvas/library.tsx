"use client";

import { useState } from "react";
import { SearchBox } from "@/components/ui/search-box";
import { actionsOfDomain } from "@/lib/ai/actions/catalog";
import { cn } from "@/lib/utils";
import { kindKey, searchLibrary, type LibraryItem } from "@/lib/workflow/editor/node-catalog";
import { addProblem } from "@/lib/workflow/editor/operations";
import { NodeIcon, NodeTile } from "../node-icon";
import { useDefinition, useEditor } from "./context";

/** 拖到画布时用的数据类型，内容是条目的键（kindKey） */
export const NODE_DRAG_TYPE = "application/x-oa-workflow-node";

/** 左侧节点库：拖到画布，或点击 / 回车添加到选中节点旁边 */
export function NodeLibrary() {
  const [query, setQuery] = useState("");
  const groups = searchLibrary(query);
  return (
    <aside className="oa-wf-side flex w-58 shrink-0 flex-col border-r border-line-chrome" aria-label="节点库">
      <div className="shrink-0 px-2 pb-2 pt-3">
        <SearchBox value={query} onChange={setQuery} placeholder="搜索节点或动作" className="h-8" />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {groups.map((group) => (
          <section key={group.label} className="mb-3">
            <h2 className="mb-1 px-2 text-[12.5px] font-medium text-ink-3">{group.label}</h2>
            {group.items.map((item) => (
              <LibraryEntry key={kindKey(item.kind)} {...item} />
            ))}
          </section>
        ))}
        {!groups.length && <p className="px-2 py-1 text-[12.5px] text-ink-3">没有匹配的节点</p>}
      </div>
    </aside>
  );
}

/** 业务模块两行：名称与动作数、说明（因动作命中搜索时改为命中的动作）；其余节点一行 */
function LibraryEntry({ kind, actions }: LibraryItem) {
  const { commands, options } = useEditor();
  const key = kindKey(kind);
  const problem = addProblem(useDefinition(), key) ?? (kind.type === "sql" && !options.canUseSql ? "SQL 节点需要 workflow:manage 权限" : null);
  return (
    <button
      type="button"
      data-node-kind={key}
      data-module={kind.module}
      // 用 aria-disabled 而不是 disabled：读屏和悬停仍能看到原因
      aria-disabled={!!problem}
      title={problem ?? `${kind.hint}。拖到画布，或点击添加`}
      draggable={!problem}
      onDragStart={(e) => {
        e.dataTransfer.setData(NODE_DRAG_TYPE, key);
        e.dataTransfer.effectAllowed = "copy";
      }}
      onClick={() => !problem && commands.add(key)}
      className={cn(
        "flex w-full gap-2 rounded-[7px] px-2 text-left text-[13.5px] focus-visible:outline-2 focus-visible:outline-ink/35",
        kind.module ? "items-start py-1.5" : "h-8 items-center",
        problem ? "cursor-default text-ink-4" : "oa-row-hover cursor-grab text-ink",
      )}
    >
      {kind.module ? <NodeTile kind={kind} className="mt-0.5" /> : <NodeIcon kind={kind} className={cn("size-4 shrink-0", !problem && "text-ink-2")} />}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate">{kind.label}</span>
          {kind.module && (
            <span className="shrink-0 text-[11.5px] text-ink-3">
              <span className="font-mono">{actionsOfDomain(kind.module).length}</span> 个动作
            </span>
          )}
        </span>
        {kind.module && <span className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-ink-3">{actions.length ? `匹配：${actions.join("、")}` : kind.hint}</span>}
      </span>
    </button>
  );
}
