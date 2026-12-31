"use client";

/** 运行的操作记录：重跑、处置、取消等，可搜索 */
import { useEffect, useState } from "react";
import { listWorkflowRunAuditsAction } from "@/app/(app)/studio/workflows/actions";
import { Avatar } from "@/components/ui/avatar";
import { SearchBox } from "@/components/ui/search-box";
import { formatDateTime } from "@/lib/format";
import type { RunAuditItem } from "@/lib/workflow/definitions-shared";

const DEBOUNCE_MS = 250;

export function RunAudits({ runId }: { runId: string }) {
  const [q, setQ] = useState("");
  const [loaded, setLoaded] = useState<{ q: string; rows: RunAuditItem[]; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(
      () =>
        void listWorkflowRunAuditsAction({ runId, q })
          .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
          .then((r) => live && setLoaded({ q, rows: r.ok ? r.data : [], error: r.ok ? null : r.error })),
      q ? DEBOUNCE_MS : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [runId, q]);

  return (
    <section aria-label="操作记录" className="border-t border-line py-4" data-run-audits>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-[14px] font-semibold text-ink">操作记录</h2>
        <span className="flex-1" />
        <SearchBox value={q} onChange={setQ} placeholder="搜索动作或操作人" className="h-8 w-56 max-md:w-full" />
      </div>
      {loaded?.error ? (
        <p className="mt-2 text-[13px] text-tag-red-ink">{loaded.error}</p>
      ) : !loaded ? (
        <p className="mt-2 text-[13px] text-ink-3">正在读取…</p>
      ) : !loaded.rows.length ? (
        <p className="mt-2 text-[13px] text-ink-3">{loaded.q.trim() ? "没有匹配的记录。" : "还没有操作记录。"}</p>
      ) : (
        <ul className="mt-1 divide-y divide-line">
          {loaded.rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-[13px]">
              <span className="font-mono text-[12.5px] text-ink-3">{formatDateTime(r.createdAt)}</span>
              <span className="font-medium text-ink">{r.action}</span>
              <span className="inline-flex items-center gap-1.5 text-ink-2">
                {r.user ? (
                  <>
                    <Avatar name={r.user.name} color={r.user.avatarColor} size={18} />
                    {r.user.name}
                  </>
                ) : (
                  "系统"
                )}
              </span>
              <span className="min-w-0 break-all text-ink-3 max-md:basis-full">{r.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
