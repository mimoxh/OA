"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Loader2, Waypoints } from "lucide-react";
import { getWorkflowReferencesAction } from "@/app/(app)/settings/workflow/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogTrigger, DrawerContent } from "@/components/ui/dialog";
import { REFERENCE_PLACE_LABELS, type ReferenceCounts, type ReferenceKind } from "@/lib/workflow/connect/references-shared";

type Target = { kind: Exclude<ReferenceKind, "skill">; id: string; name: string };
type Loaded = Awaited<ReturnType<typeof getWorkflowReferencesAction>>;

export const isReferenced = (c: ReferenceCounts) => c.workflows + c.skills > 0;
export const DELETE_BLOCKED = "有流程或 Skill 在使用，只能停用";

/** 使用的流程数；另有 Skill 在用时一并列出 */
export function UsedBy({ usedBy }: { usedBy: ReferenceCounts }) {
  return (
    <>
      <span className="font-mono">{usedBy.workflows}</span>
      {usedBy.skills > 0 && (
        <span className="ml-1.5 text-[12.5px] text-ink-3">
          另有 <span className="font-mono">{usedBy.skills}</span> 个 Skill
        </span>
      )}
    </>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-[13px] font-medium text-ink-2">
        {title} <span className="font-mono">{count}</span>
      </h3>
      <ul className="mt-1 divide-y divide-line text-[13.5px]">{children}</ul>
    </section>
  );
}

/** 查看人无权查看的流程，只说明数量 */
export function HiddenWorkflows({ count }: { count: number }) {
  return (
    <li className="py-2 text-[13px] text-ink-3">
      另有 <span className="font-mono">{count}</span> 个流程你无权查看，请联系流程所有者处理
    </li>
  );
}

function References({ kind, id }: Target) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let live = true;
    getWorkflowReferencesAction(kind, id)
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setLoaded(r));
    return () => {
      live = false;
    };
  }, [kind, id, reloads]);

  if (!loaded) return <Loader2 className="size-4 animate-spin text-ink-3" aria-label="加载中" />;
  if (!loaded.ok)
    return (
      <div className="flex items-center gap-3 text-[13.5px] text-ink-2" role="alert">
        {loaded.error}
        <Button size="xs" onClick={() => setReloads((n) => n + 1)}>
          重试
        </Button>
      </div>
    );
  const { workflows, hidden, skills } = loaded.data;
  if (!workflows.length && !hidden && !skills.length) return <p className="text-[13px] text-ink-3">已经没有流程或 Skill 使用，刷新后可以删除</p>;
  return (
    <div className="space-y-5" data-workflow-references>
      {workflows.length + hidden > 0 && (
        <Section title="流程" count={workflows.length + hidden}>
          {workflows.map((w) => (
            <li key={w.id} className="flex items-baseline justify-between gap-3 py-2">
              <span className="min-w-0 break-words text-ink">{w.name}</span>
              <span className="shrink-0 text-[12.5px] text-ink-3">{w.places.map((p) => REFERENCE_PLACE_LABELS[p]).join("、")}</span>
            </li>
          ))}
          {hidden > 0 && <HiddenWorkflows count={hidden} />}
        </Section>
      )}
      {skills.length > 0 && (
        <Section title="Skill" count={skills.length}>
          {skills.map((s) => (
            <li key={s.id} className="break-words py-2 text-ink">
              {s.name}
            </li>
          ))}
        </Section>
      )}
    </div>
  );
}

export function ReferencesButton(target: Target) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs">
          <Waypoints className="size-3.5" />
          引用
        </Button>
      </DialogTrigger>
      <DrawerContent
        title={`「${target.name}」的引用`}
        description="查看正在使用它的流程与 Skill"
        header={
          <>
            <div className="truncate text-[17px] font-semibold tracking-[-0.015em] text-ink">{target.name}</div>
            <p className="mt-1 text-[13px] text-ink-3">以下流程与 Skill 都不再使用它之后才能删除，历史版本不影响。</p>
          </>
        }
      >
        <References {...target} />
      </DrawerContent>
    </Dialog>
  );
}
