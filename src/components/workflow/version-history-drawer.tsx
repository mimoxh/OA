"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Loader2, RotateCcw } from "lucide-react";
import { listWorkflowVersionsAction } from "@/app/(app)/workflows/actions";
import { Avatar } from "@/components/ui/avatar";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DrawerContent } from "@/components/ui/dialog";
import { formatDateTime } from "@/lib/format";
import { WORKFLOW_VERSION_STATUS } from "@/lib/workflow/publish-shared";
import { PublishDialog } from "./publish-dialog";

type Loaded = Awaited<ReturnType<typeof listWorkflowVersionsAction>>;

/** 版本历史抽屉：能看流程的人都能看，能发布的人可以回滚。挂载即加载，放在 Dialog 里打开时才挂载 */
export function VersionHistoryDrawer(props: { workflowId: string; name: string }) {
  return (
    <DrawerContent
      title={`「${props.name}」的版本`}
      description="查看历史版本与回滚"
      header={
        <>
          <div className="truncate text-[17px] font-semibold tracking-[-0.015em] text-ink">{props.name}</div>
          <p className="mt-1 text-[13px] text-ink-3">回滚会用旧版本的内容生成新版本。真人批过且内容、能力与运行身份都没变的，立即生效；否则按普通发布判断。</p>
        </>
      }
    >
      <Versions {...props} />
    </DrawerContent>
  );
}

function Versions({ workflowId, name }: { workflowId: string; name: string }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reloads, setReloads] = useState(0);
  const [rollback, setRollback] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    listWorkflowVersionsAction(workflowId)
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setLoaded(r));
    return () => {
      live = false;
    };
  }, [workflowId, reloads]);
  const reload = () => setReloads((n) => n + 1);

  if (!loaded) return <Loader2 className="size-4 animate-spin text-ink-3" aria-label="加载中" />;
  if (!loaded.ok)
    return (
      <div className="flex items-center gap-3 text-[13.5px] text-ink-2" role="alert">
        {loaded.error}
        <Button size="xs" onClick={reload}>
          重试
        </Button>
      </div>
    );
  if (!loaded.data.length) return <p className="text-[13.5px] text-ink-3">还没有提交过发布。</p>;

  return (
    <>
      <ul className="divide-y divide-line" data-workflow-versions>
        {loaded.data.map((v) => (
          <li key={v.id} className="flex items-start gap-3 py-3">
            <span className="w-10 shrink-0 font-mono text-[14px] font-medium leading-5 text-ink">v{v.version}</span>
            <div className="min-w-0 flex-1">
              <div className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1">
                {v.current ? <Badge color="green">当前版本</Badge> : <StatusBadge map={WORKFLOW_VERSION_STATUS} value={v.status} />}
                {v.rollbackFrom !== null && (
                  <span className="text-[12.5px] text-ink-3">
                    回滚自 <span className="font-mono">v{v.rollbackFrom}</span>
                  </span>
                )}
              </div>
              {v.exemption && (
                <p className="mt-1 whitespace-pre-wrap text-[13.5px] text-ink-2 [overflow-wrap:anywhere]" data-version-exemption>
                  {v.exemption}
                </p>
              )}
              {v.note && <p className="mt-1 whitespace-pre-wrap text-[13.5px] text-ink-2 [overflow-wrap:anywhere]">{v.note}</p>}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
                {v.submittedBy && (
                  <span className="inline-flex items-center gap-1.5">
                    <Avatar name={v.submittedBy.name} color={v.submittedBy.avatarColor} size={18} />
                    {v.submittedBy.name}
                  </span>
                )}
                <span className="font-mono">{formatDateTime(v.createdAt)}</span>
                <span className="font-mono" title={`内容哈希 ${v.contentHash}`}>
                  {v.contentHash.slice(0, 8)}
                </span>
                {v.approvalId && (
                  <Link href={`/oa/approvals/${v.approvalId}`} className="text-ink-2 hover:underline">
                    审批单
                  </Link>
                )}
              </div>
            </div>
            {v.canRollback && (
              <Button size="xs" onClick={() => setRollback(v.id)}>
                <RotateCcw className="size-3" />
                回滚
              </Button>
            )}
          </li>
        ))}
      </ul>
      <Dialog open={rollback !== null} onOpenChange={(open) => !open && setRollback(null)}>
        {rollback && <PublishDialog workflowId={workflowId} name={name} target={{ versionId: rollback }} onClose={() => setRollback(null)} onSubmitted={reload} />}
      </Dialog>
    </>
  );
}
