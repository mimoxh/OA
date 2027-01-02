"use client";

import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import { ACTION_MODULES, ACTION_MODULE_META, type ActionModule } from "@/lib/workflow/core/action-modules";
import type { ActionOption } from "@/lib/workflow/definitions-shared";
import { RISK_COLOR } from "@/lib/workflow/publish-shared";
import { Frame, useFieldControl } from "./fields";

/** 只读动作没有等级，写 L0 */
export function RiskBadges({ risks }: Pick<ActionOption, "risks">) {
  return (
    <span className="flex shrink-0 items-center gap-2">
      {(risks.length ? risks : (["L0"] as const)).map((r) => (
        <Badge key={r} color={r === "L0" ? "gray" : RISK_COLOR[r]}>
          <span className="font-mono text-[12px]">{r}</span>
        </Badge>
      ))}
    </span>
  );
}

/** 模块节点只列本模块的动作；旧版节点列出全部，按模块分。查询都在操作前面 */
function groupActions(actions: readonly ActionOption[], module: ActionModule | undefined, query: string): { label: string; items: ActionOption[] }[] {
  const q = query.trim().toLowerCase();
  const hit = (a: ActionOption) => [a.label, a.key, a.description].some((t) => t.toLowerCase().includes(q));
  return (module ? [module] : ACTION_MODULES).flatMap((m) =>
    (["read", "write"] as const).flatMap((effect) => {
      const items = actions.filter((a) => a.module === m && a.effect === effect && hit(a));
      const label = effect === "read" ? "查询" : "操作";
      return items.length ? [{ label: module ? label : `${ACTION_MODULE_META[m].label} · ${label}`, items }] : [];
    }),
  );
}

/** 弹层里的内容。listId 供触发它的按钮指明控制的是哪个列表。筛选框一直持有焦点，上下键移动，回车选中；Esc 由弹层处理 */
export function ActionList({ listId: id, actions, module, value, onPick }: { listId: string; actions: readonly ActionOption[]; module?: ActionModule; value: string; onPick: (key: string) => void }) {
  const [query, setQuery] = useState("");
  const groups = groupActions(actions, module, query);
  const flat = groups.flatMap((g) => g.items);
  const [active, setActive] = useState(() => Math.max(0, flat.findIndex((a) => a.key === value)));
  const optionId = (key: string) => `${id}-${key}`;
  const reveal = (key: string | undefined) => key && document.getElementById(optionId(key))?.scrollIntoView({ block: "nearest" });
  // 打开时停在当前的动作上
  useEffect(() => void document.getElementById(`${id}-${value}`)?.scrollIntoView({ block: "nearest" }), [id, value]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (flat[active]) onPick(flat[active].key);
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && flat.length) {
      e.preventDefault();
      const next = (active + (e.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length;
      setActive(next);
      reveal(flat[next].key);
    }
  };
  return (
    <>
      <Input
        autoFocus
        role="combobox"
        aria-expanded
        aria-controls={id}
        aria-autocomplete="list"
        aria-activedescendant={flat[active] && optionId(flat[active].key)}
        aria-label="筛选动作"
        placeholder="筛选动作"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      {/* 窗口矮时跟着可用高度缩短，减去的是筛选框与内边距 */}
      <div id={id} role="listbox" aria-label="动作" className="mt-1 max-h-[min(20rem,calc(var(--radix-popover-content-available-height,100vh)-3.5rem))] overflow-y-auto">
        {groups.map((g, i) => (
          <div key={g.label} role="group" aria-labelledby={`${id}-g${i}`}>
            <h3 id={`${id}-g${i}`} className="px-2 pb-1 pt-2 text-[12px] font-medium text-ink-3">
              {g.label}
            </h3>
            {g.items.map((a) => (
              <div
                key={a.key}
                id={optionId(a.key)}
                role="option"
                aria-selected={a.key === value}
                data-action={a.key}
                title={a.description}
                onPointerMove={() => setActive(flat.indexOf(a))}
                onClick={() => onPick(a.key)}
                className={cn("flex cursor-pointer items-center gap-3 rounded-[6px] px-2 py-1.5", flat[active] === a && "bg-hover")}
              >
                <span className="min-w-0 flex-1">
                  <span className={cn("block truncate text-[13px] text-ink", a.key === value && "font-medium")}>{a.label}</span>
                  <span className="block truncate font-mono text-[11.5px] text-ink-3">{a.key}</span>
                </span>
                <RiskBadges risks={a.risks} />
              </div>
            ))}
          </div>
        ))}
        {!flat.length && <p className="px-2 py-3 text-[13px] text-ink-3">没有匹配的动作</p>}
      </div>
    </>
  );
}

/** problem：动作不属于节点的模块。已存的动作照样显示，由编辑者自己改 */
export function ActionField({ actions, module, value, problem, onChange }: { actions: readonly ActionOption[]; module?: ActionModule; value: string; problem: string | null; onChange: (key: string) => void }) {
  const c = useFieldControl("config.actionKey");
  const listId = useId();
  const [open, setOpen] = useState(false);
  const chosen = actions.find((a) => a.key === value);
  const errors = [...new Set([...c.errors, ...(problem ? [problem] : [])])];
  return (
    <Frame id={c.id} label="动作" required hint={chosen?.description} errorId={c.errorId} errors={errors}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            {...c.props}
            role="combobox"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={listId}
            aria-invalid={errors.length > 0}
            aria-describedby={errors.length ? c.errorId : undefined}
            className={cn(
              "flex h-[34px] w-full items-center gap-2 rounded-[7px] border border-line-strong bg-canvas px-2.5 text-left text-sm transition-shadow focus:border-accent focus:outline-none focus:ring-[3px] focus:ring-accent/15 disabled:bg-sidebar",
              errors.length > 0 && "border-danger",
            )}
          >
            <span className={cn("min-w-0 flex-1 truncate", value ? "text-ink" : "text-ink-3")}>{chosen?.label ?? (value ? `${value}（不可用）` : "选择动作")}</span>
            {chosen && <RiskBadges risks={chosen.risks} />}
            <ChevronDown className="size-3.5 shrink-0 text-ink-3" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-76 max-w-[calc(100vw-1rem)] p-1.5">
          <ActionList
            listId={listId}
            actions={actions}
            module={module}
            value={value}
            onPick={(key) => {
              setOpen(false);
              if (key !== value) onChange(key);
            }}
          />
        </PopoverContent>
      </Popover>
    </Frame>
  );
}
