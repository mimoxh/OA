"use client";

/**
 * Orca v4 页头右侧「AI 用量」胶囊按钮（仅 orca:admin 渲染）：
 * 显示所有窗口峰值百分比，圆点 <70% 冷灰、70–90% 琥珀、>=90% 红色；点击滑出右侧用量抽屉。
 */
import { useState } from "react";
import type { OrcaUsageDTO } from "@/lib/orca/v3/dto";
import { Dot } from "@/components/ui/badge";
import { useOrcaResource } from "@/components/orca/workbench/use-orca-resource";
import { UsageDrawer } from "./usage-drawer";

export function UsageCapsule() {
  const [open, setOpen] = useState(false);
  const res = useOrcaResource<OrcaUsageDTO>("/api/orca/usage", { refreshMs: 60_000 });

  const peak = res.data?.peak ?? null;
  const pct = peak ? Math.round(peak.usedPercent) : null;
  const dotColor = pct === null ? "gray" : pct >= 90 ? "red" : pct >= 70 ? "orange" : "gray";

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="oa-btn-keycap inline-flex h-8 md:h-[33px] shrink-0 items-center gap-1.5 rounded-[7px] px-2.5 text-[12.5px] font-medium text-ink"
        title={peak ? `峰值：${peak.label} ${pct}%` : "查看 AI 提供商用量"}
        data-orca-usage-capsule
      >
        <Dot color={dotColor} />
        <span>AI 用量</span>
        <span className="font-mono tabular-nums text-ink-2" data-orca-usage-peak>
          {pct !== null ? `${pct}%` : "—"}
        </span>
      </button>

      <UsageDrawer
        open={open}
        onClose={() => setOpen(false)}
        usage={res.data}
        loading={res.loading}
        error={res.error}
        onRefresh={res.refresh}
      />
    </>
  );
}
