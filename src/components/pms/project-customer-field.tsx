"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Building2, Check, Search, SquareArrowOutUpRight, UserRoundCheck } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { useAction } from "@/components/ui/use-action";
import { updateProject } from "@/app/(app)/pms/actions";
import { cn } from "@/lib/utils";

export type ProjectCustomerOption = { id: string; name: string };

const INTERNAL_LABEL = "内部项目（无客户）";

/** 项目属性里的客户内联选择：customers 为 null 表示查看者没有 CRM 客户查看权，只能只读展示当前值。 */
export function ProjectCustomerField({
  projectId,
  customer,
  customers,
  canManage,
  canOpenCustomer,
}: {
  projectId: string;
  customer: ProjectCustomerOption | null;
  customers: ProjectCustomerOption[] | null;
  canManage: boolean;
  canOpenCustomer: boolean;
}) {
  const editable = canManage && customers !== null;
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const filtered = useMemo(() => {
    const key = q.trim().toLowerCase();
    const list = customers ?? [];
    return key ? list.filter((item) => item.name.toLowerCase().includes(key)) : list;
  }, [customers, q]);
  const optionCount = filtered.length + 1;
  const optionId = (index: number) => `project-customer-option-${projectId}-${index}`;

  if (!editable) {
    return (
      <div data-project-customer="readonly" className="flex min-h-7 min-w-0 items-center gap-1.5 text-sm">
        {customer ? (
          canOpenCustomer ? (
            <Link href={`/crm/customers/${customer.id}`} className="truncate hover:text-accent hover:underline">
              🏢 {customer.name}
            </Link>
          ) : (
            <span className="truncate">🏢 {customer.name}</span>
          )
        ) : (
          <span className="text-ink-3">内部项目</span>
        )}
      </div>
    );
  }

  const pick = (id: string | null) => {
    setOpen(false);
    setQ("");
    if ((id ?? null) !== (customer?.id ?? null)) void run(() => updateProject(projectId, { customerId: id }));
  };
  const pickIndex = (index: number) => {
    if (index >= 0 && index < optionCount) pick(index === 0 ? null : filtered[index - 1].id);
  };
  const toggle = (next: boolean) => {
    setOpen(next);
    setQ("");
    // 高亮停在当前客户上：打开后直接回车不会改动任何东西
    const at = (customers ?? []).findIndex((item) => item.id === customer?.id);
    setActiveIndex(!customer ? 0 : at < 0 ? -1 : at + 1);
  };

  return (
    <div data-project-customer="edit" className="flex min-w-0 items-center gap-1">
      <Popover open={open} onOpenChange={toggle}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={pending}
            className={cn(
              "-mx-1.5 flex min-h-7 max-w-full min-w-0 items-center rounded px-1.5 text-left text-sm transition-colors duration-instant",
              "hover:bg-hover data-[state=open]:bg-hover",
              pending && "opacity-60",
            )}
            title="编辑客户"
          >
            {customer ? <span className="truncate">🏢 {customer.name}</span> : <span className="text-ink-3">内部项目</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] p-1.5">
          <div className="relative mb-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
            <input
              autoFocus
              role="combobox"
              aria-expanded="true"
              aria-controls="project-customer-listbox"
              aria-activedescendant={activeIndex >= 0 && activeIndex < optionCount ? optionId(activeIndex) : undefined}
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                // 有搜索词时高亮第一个匹配的客户；没有匹配时回车无效，不会误选「内部项目」
                setActiveIndex(e.target.value.trim() ? 1 : 0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveIndex((i) => Math.min(optionCount - 1, i + 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveIndex((i) => Math.max(0, i - 1));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  pickIndex(activeIndex);
                }
              }}
              placeholder="搜索客户…"
              className="h-8 w-full rounded border border-line-strong bg-canvas pl-7 pr-2 text-[13px] placeholder:text-ink-3 focus:border-accent focus:outline-none"
            />
          </div>
          <div id="project-customer-listbox" role="listbox" aria-label="项目客户" className="max-h-64 overflow-y-auto">
            {[
              { id: null as string | null, name: INTERNAL_LABEL, index: 0 },
              ...filtered.map((item, index) => ({ ...item, index: index + 1 })),
            ].map((item) => {
              const selected = item.id === (customer?.id ?? null);
              const active = item.index === activeIndex;
              return (
                <button
                  key={item.id ?? "internal"}
                  id={optionId(item.index)}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onMouseEnter={() => setActiveIndex(item.index)}
                  onClick={() => pick(item.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] hover:bg-hover pointer-coarse:py-2.5",
                    active && "bg-hover",
                  )}
                >
                  {item.id ? <Building2 className="size-4 shrink-0 text-ink-3" /> : <UserRoundCheck className="size-4 shrink-0 text-ink-3" />}
                  <span className={cn("min-w-0 flex-1 truncate", item.id ? "text-ink" : "text-ink-2")}>{item.name}</span>
                  {selected && <Check className="size-3.5 shrink-0 text-accent" />}
                </button>
              );
            })}
            {q.trim() && filtered.length === 0 && <div className="py-3 text-center text-xs text-ink-3">没有匹配的客户</div>}
          </div>
        </PopoverContent>
      </Popover>
      {customer && canOpenCustomer && (
        <Link
          href={`/crm/customers/${customer.id}`}
          aria-label="打开客户"
          title="打开客户"
          className="flex size-7 shrink-0 items-center justify-center rounded-[6px] text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:size-10"
        >
          <SquareArrowOutUpRight className="size-3.5" />
        </Link>
      )}
    </div>
  );
}
