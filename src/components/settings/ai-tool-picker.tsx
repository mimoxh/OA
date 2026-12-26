"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { AI_ACTION_DOMAIN_EXTRAS, AI_ACTION_DOMAINS, AI_RISK_META, actionsOfDomain, type AiActionDomain } from "@/lib/ai/actions/catalog";
import { AI_STANDARD_AGENT_TOOLS, AI_TOOL_DEFS, missingStandardTools, type AiCapabilityName } from "@/lib/ai/shared";

type Item = { name: AiCapabilityName; label: string; emoji: string; description: string; risk: string; riskColor: "gray" | "green" | "blue" | "red" | "orange"; riskTitle: string };

function itemsOf(domain: AiActionDomain): Item[] {
  const extras: Item[] = (AI_ACTION_DOMAIN_EXTRAS[domain] ?? []).flatMap((n) => {
    const t = AI_TOOL_DEFS.find((d) => d.name === n);
    return t ? [{ name: t.name, label: t.label, emoji: t.emoji, description: t.description, risk: "L0", riskColor: "gray" as const, riskTitle: AI_RISK_META.L0.label }] : [];
  });
  const actions: Item[] = actionsOfDomain(domain).map((a) =>
    a.risk === "dynamic"
      ? { name: a.name as AiCapabilityName, label: a.label, emoji: a.emoji, description: a.description, risk: "动态", riskColor: "orange", riskTitle: a.riskHint ?? "按目标归属动态判级" }
      : { name: a.name as AiCapabilityName, label: a.label, emoji: a.emoji, description: a.description, risk: a.risk, riskColor: AI_RISK_META[a.risk].color, riskTitle: AI_RISK_META[a.risk].label },
  );
  return [...extras, ...actions];
}

/** 按业务模块折叠分组的 Agent 能力勾选：每组可全选 / 清空，标注风险等级（L0 只读 / L1 直执可撤销 / L2 确认 / L3 强确认 / 动态判级） */
export function AiToolPicker({ value, onChange }: { value: readonly string[]; onChange: (next: AiCapabilityName[]) => void }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const set = new Set(value);
  const emit = (next: Set<string>) => onChange([...next] as AiCapabilityName[]);
  const missing = missingStandardTools(value);
  const enabledStandard = AI_STANDARD_AGENT_TOOLS.length - missing.length;
  return (
    <div className="space-y-2" data-ai-tool-picker>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md bg-sidebar px-2.5 py-2" data-tool-picker-toolbar>
        <span className="min-w-0 flex-1 text-xs text-ink-2" data-tool-count>
          已启用 <b className="tabular-nums text-ink">{enabledStandard}</b> / {AI_STANDARD_AGENT_TOOLS.length} 个标准业务工具
        </span>
        <button
          type="button"
          onClick={() => onChange([...AI_STANDARD_AGENT_TOOLS])}
          className="shrink-0 rounded-md border border-line-strong bg-canvas px-2 py-1 text-xs text-ink hover:bg-hover pointer-coarse:py-1.5"
          title="启用全模块标准工具集：全部业务动作 + 工作台摘要（写操作仍按 L1 / L2 / L3 治理）"
          data-tool-select-recommended
        >
          一键全选推荐工具
        </button>
        <button
          type="button"
          disabled={!missing.length}
          onClick={() => onChange([...value, ...missing] as AiCapabilityName[])}
          className="shrink-0 rounded-md bg-accent px-2 py-1 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40 pointer-coarse:py-1.5"
          title={missing.length ? `补齐尚未启用的 ${missing.length} 个业务工具（保留已勾选的其他工具）` : "已启用全部标准业务工具"}
          data-tool-sync-new
        >
          同步新增业务工具{missing.length ? `（+${missing.length}）` : ""}
        </button>
      </div>
      {AI_ACTION_DOMAINS.map((d) => {
        const items = itemsOf(d.key);
        const picked = items.filter((i) => set.has(i.name)).length;
        const all = picked === items.length;
        const expanded = open[d.key] ?? false;
        const toggleAll = () => {
          const next = new Set(set);
          for (const i of items) {
            if (all) next.delete(i.name);
            else next.add(i.name);
          }
          emit(next);
        };
        return (
          <div key={d.key} className="min-w-0 rounded-md border border-line" data-tool-domain={d.key}>
            <div className="flex min-w-0 items-center gap-2 px-2.5 py-2">
              <button
                type="button"
                onClick={() => setOpen({ ...open, [d.key]: !expanded })}
                aria-expanded={expanded}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px] font-medium text-ink"
              >
                <ChevronRight className={cn("size-3.5 shrink-0 text-ink-3 transition-transform", expanded && "rotate-90")} />
                <span className="shrink-0">{d.emoji}</span>
                <span className="truncate">{d.label}</span>
                <span className={cn("shrink-0 text-xs font-normal", picked ? "text-accent" : "text-ink-3")}>
                  {picked}/{items.length}
                </span>
              </button>
              <button type="button" onClick={toggleAll} className="shrink-0 rounded px-1.5 py-0.5 text-xs text-ink-2 hover:bg-hover pointer-coarse:py-1.5" data-tool-domain-toggle>
                {all ? "取消全选" : "全选"}
              </button>
            </div>
            {expanded && (
              <div className="grid grid-cols-1 gap-1.5 border-t border-line px-2.5 py-2 sm:grid-cols-2">
                {items.map((i) => (
                  <label key={i.name} className="flex min-w-0 cursor-pointer items-start gap-2 rounded px-1 py-1 text-sm text-ink hover:bg-hover">
                    <input
                      type="checkbox"
                      className="mt-1 size-3.5 shrink-0 rounded border-line-strong accent-accent"
                      checked={set.has(i.name)}
                      onChange={() => {
                        const next = new Set(set);
                        if (next.has(i.name)) next.delete(i.name);
                        else next.add(i.name);
                        emit(next);
                      }}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 flex-wrap items-center gap-1">
                        <span className="break-words">
                          {i.emoji} {i.label}
                        </span>
                        <span title={i.riskTitle}>
                          <Badge color={i.riskColor} className="h-4 px-1 text-[10px]">
                            {i.risk}
                          </Badge>
                        </span>
                      </span>
                      <span className="block break-words text-xs text-ink-3">{i.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
