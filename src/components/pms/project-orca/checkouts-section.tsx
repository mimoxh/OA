"use client";

import { ExternalLink } from "lucide-react";
import type { ProjectOrcaLogicalProjectDTO, ProjectOrcaSummaryDTO } from "@/lib/orca/types";

function Dot({ color }: { color: "green" | "gray" | "orange" | "red" | "teal" | "blue" }) {
  const cls = {
    green: "bg-[var(--dot-teal)]", gray: "bg-[var(--dot-gray)]", orange: "bg-[var(--dot-amber)]",
    red: "bg-[var(--dot-red)]", teal: "bg-[var(--dot-teal)]", blue: "bg-[var(--dot-blue)]",
  }[color];
  return <span className={`inline-block size-[7px] shrink-0 rounded-full ${cls}`} />;
}

const CATEGORY_LABEL: Record<string, string> = {
  cross_git: "跨机 Git 项目",
  single_git: "单机 Git 项目",
  local_git: "本地仓库",
  folder: "文件夹工作区",
};

/** 单个绑定逻辑项目的简洁只读摘要（去掉底层主机检出运维细节，仅保留绑定关系与只读状态）。 */
export function LogicalCheckoutBlock({ lp, summary }: { lp: ProjectOrcaLogicalProjectDTO; summary: ProjectOrcaSummaryDTO }) {
  const onlineCount = lp.checkouts.filter((co) => co.instanceOnline && co.ready).length;
  const primaryBranch = lp.policy?.targetBranch ?? lp.checkouts[0]?.currentBranch ?? null;

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-[9px] border border-line px-3.5 py-2.5"
      data-project-orca-logical={lp.orcaProjectId}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <Dot color={onlineCount > 0 ? "teal" : "gray"} />
        <span className="text-[14px] font-semibold text-ink">{lp.displayName}</span>
        <span className="text-[12px] text-ink-3">{CATEGORY_LABEL[lp.category] ?? lp.category}</span>
        {lp.remote.summary && (
          <span className="min-w-0 truncate font-mono text-[11.5px] text-ink-3">{lp.remote.summary}</span>
        )}
        {primaryBranch && (
          <span className="font-mono text-[11.5px] text-ink-2">@{primaryBranch}</span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-3 text-[12px]">
        {(lp.remote.primary as { webUrl?: string } | null)?.webUrl && (
          <a
            href={(lp.remote.primary as { webUrl?: string }).webUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 text-link hover:underline"
          >
            远端 <ExternalLink className="size-3" />
          </a>
        )}
        {summary.isAdmin && (
          <a
            href={`/orca?tab=projects&project=${encodeURIComponent(lp.orcaProjectId)}`}
            className="text-ink-2 underline-offset-2 hover:text-ink hover:underline"
          >
            在 Orca 中查看
          </a>
        )}
      </div>
    </div>
  );
}
