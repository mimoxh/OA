"use client";

import { useEffect, useState } from "react";
import { Loader2, UserPlus, X } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Button, IconButton } from "@/components/ui/button";
import { DrawerContent } from "@/components/ui/dialog";
import { controlRowClass, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { loadWorkflowMembersAction, removeWorkflowMemberAction, setWorkflowMemberAction } from "@/app/(app)/studio/workflows/actions";
import type { ActionResult } from "@/lib/action";
import { cn } from "@/lib/utils";
import { WORKFLOW_MEMBER_ROLE_OPTIONS, WORKFLOW_ROLE_LABELS } from "@/lib/workflow/definitions-shared";

type Loaded = Awaited<ReturnType<typeof loadWorkflowMembersAction>>;

const roleOptions = WORKFLOW_MEMBER_ROLE_OPTIONS.map((r) => (
  <option key={r.value} value={r.value}>
    {r.label}
  </option>
));

/** 成员抽屉：流程成员都能查看，canManage（所有者）可增删改。挂载即加载，放在 Dialog 里打开时才挂载 */
export function WorkflowMembersDrawer(props: { workflowId: string; name: string; canManage: boolean }) {
  return (
    <DrawerContent
      title={`「${props.name}」的成员`}
      description="查看与管理流程成员"
      header={
        <>
          <div className="truncate text-[17px] font-semibold tracking-[-0.015em] text-ink">{props.name}</div>
          <p className="mt-1 text-[13px] text-ink-3">只有所有者和这里的成员能打开这个流程。</p>
        </>
      }
    >
      <Members {...props} />
    </DrawerContent>
  );
}

function Members({ workflowId, canManage }: { workflowId: string; canManage: boolean }) {
  const { run, pending } = useAction();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [version, setVersion] = useState(0);
  const [adding, setAdding] = useState({ userId: "", role: "VIEWER" });

  useEffect(() => {
    let live = true;
    loadWorkflowMembersAction(workflowId)
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setLoaded(r));
    return () => {
      live = false;
    };
  }, [workflowId, version]);
  const reload = () => setVersion((v) => v + 1);

  const change = async (fn: () => Promise<ActionResult<void>>, success: string) => {
    const r = await run(fn, { success, refresh: false });
    reload();
    return r.ok;
  };
  /** 先显示新角色再保存；保存失败时重新加载会还原 */
  const changeRole = (userId: string, role: string) => {
    setLoaded((l) => (l?.ok ? { ...l, data: { ...l.data, members: l.data.members.map((m) => (m.id === userId ? { ...m, role: role as typeof m.role } : m)) } } : l));
    void change(() => setWorkflowMemberAction({ workflowId, userId, role }), "角色已更新");
  };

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
  const { members, candidates } = loaded.data;

  return (
    <div data-workflow-members>
      <ul className="divide-y divide-line">
        {members.map((m) => (
          <li key={m.id} className="flex items-center gap-2.5 py-2">
            <Avatar name={m.name} color={m.avatarColor} size={28} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] text-ink">{m.name}</span>
              {!m.canOpen && <span className="block text-[12.5px] text-ink-3">账号已停用或没有工作流查看权限，暂时打不开</span>}
            </span>
            {canManage && m.role !== "OWNER" ? (
              <>
                <Select
                  aria-label={`${m.name} 的角色`}
                  className="w-24 shrink-0"
                  value={m.role}
                  disabled={pending}
                  onChange={(e) => changeRole(m.id, e.target.value)}
                >
                  {roleOptions}
                </Select>
                <IconButton title={`移除 ${m.name}`} aria-label={`移除 ${m.name}`} disabled={pending} onClick={() => void change(() => removeWorkflowMemberAction({ workflowId, userId: m.id }), "已移除成员")}>
                  <X className="size-3.5" />
                </IconButton>
              </>
            ) : (
              <span className="text-[13px] text-ink-3">{WORKFLOW_ROLE_LABELS[m.role]}</span>
            )}
          </li>
        ))}
      </ul>
      {canManage && (
        <div className="mt-3 border-t border-line pt-4">
          <div className={cn(controlRowClass, "max-sm:flex-wrap")}>
            <Select aria-label="选择成员" className="min-w-0 flex-1 max-sm:basis-full" value={adding.userId} onChange={(e) => setAdding({ ...adding, userId: e.target.value })}>
              <option value="">选择要添加的成员</option>
              {candidates.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
            <Select aria-label="角色" className="w-24 shrink-0" value={adding.role} onChange={(e) => setAdding({ ...adding, role: e.target.value })}>
              {roleOptions}
            </Select>
            <Button
              variant="primary"
              disabled={!adding.userId || pending}
              onClick={async () => {
                if (await change(() => setWorkflowMemberAction({ workflowId, ...adding }), "已添加成员")) setAdding({ ...adding, userId: "" });
              }}
            >
              <UserPlus className="size-3.5" />
              添加
            </Button>
          </div>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
            {WORKFLOW_MEMBER_ROLE_OPTIONS.map((r) => (
              <div key={r.value} className="contents">
                <dt className="text-ink-2">{r.label}</dt>
                <dd>{r.hint}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}
