"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { DateRangeFilter } from "@/components/finance/date-range-filter";
import { FilterPills } from "@/components/ui/common";
import { Select } from "@/components/ui/input";
import { WORKFLOW_RUN_STATUS } from "@/lib/workflow/definitions-shared";
import { RUN_TRIGGER_FILTERS } from "@/lib/workflow/run-filter";

/** 运行记录的筛选，全部同步到地址栏 */
export function RunFilters({ starters }: { starters: readonly { id: string; name: string }[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const select = (param: "trigger" | "by", label: string, options: readonly { value: string; label: string }[]) => (
    <Select
      aria-label={label}
      className="h-8 w-auto min-w-32 text-[13px] max-md:h-9 max-md:min-w-0 max-md:flex-1"
      value={params.get(param) ?? ""}
      onChange={(e) => {
        const next = new URLSearchParams(params.toString());
        if (e.target.value) next.set(param, e.target.value);
        else next.delete(param);
        router.replace(`${pathname}${next.toString() ? `?${next}` : ""}`);
      }}
    >
      <option value="">全部{label}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </Select>
  );
  return (
    <div className="mb-3 space-y-2">
      <FilterPills options={Object.entries(WORKFLOW_RUN_STATUS).map(([value, { label }]) => ({ value, label }))} />
      <div className="flex flex-wrap items-center gap-2">
        {select("trigger", "触发方式", RUN_TRIGGER_FILTERS)}
        {select("by", "发起人", starters.map((s) => ({ value: s.id, label: s.name })))}
        <DateRangeFilter />
      </div>
    </div>
  );
}
