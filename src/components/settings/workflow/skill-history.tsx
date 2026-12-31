"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { History, Loader2 } from "lucide-react";
import { getWorkflowSkillHistoryAction, upgradeSkillInDraftsAction } from "@/app/(app)/settings/workflow/actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { useAction } from "@/components/ui/use-action";
import { Dialog, DialogTrigger, DrawerContent } from "@/components/ui/dialog";
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import { formatDateTime } from "@/lib/format";
import type { SkillContent, SkillOptions, SkillUpgradeResult, SkillUsage, WorkflowSkillView } from "@/lib/workflow/connect/skills-shared";
import { workflowHref } from "@/lib/workflow/href";
import { HiddenWorkflows } from "./references";

type Loaded = Awaited<ReturnType<typeof getWorkflowSkillHistoryAction>>;

const argLines = (args: { key: string; value: string }[]) => args.map((a) => `${a.key} = ${a.value}`);

/** 一个修订的主要内容，逐行显示 */
function linesOf(c: SkillContent, options: SkillOptions): string[] {
  const params = c.params.length ? [`参数：${c.params.map((p) => `${p.key}${p.required ? "*" : ""}`).join("、")}`] : [];
  switch (c.kind) {
    case "prompt": {
      const agent = options.agents.find((a) => a.id === c.config.agentId)?.name ?? "（你无权使用，或已停用）";
      return [...params, `助手：${agent}${c.config.modelId ? ` · ${c.config.modelId}` : ""}`, ...(c.config.system ? [c.config.system] : []), c.config.prompt, ...(c.outputs.length ? [`输出：${c.outputs.map((o) => o.key).join("、")}`] : [])];
    }
    case "http":
      return [...params, `${options.connections.find((x) => x.id === c.config.connectionId)?.name ?? "（连接已停用或删除）"}：${c.config.method} ${c.config.url}`, ...c.config.headers.map((h) => `${h.key}: ${h.value}`), ...(c.config.body ? [c.config.body] : [])];
    case "mcp":
      return [...params, `${options.tools.find((t) => t.serverId === c.config.serverId)?.serverName ?? "（工具已停用或删除）"} · ${c.config.toolName}`, ...argLines(c.config.args)];
    case "oa_action":
      return [...params, aiActionMeta(c.config.actionKey)?.label ?? c.config.actionKey, ...argLines(c.config.args)];
  }
}

function Usage({ usage, hidden, latest }: { usage: SkillUsage[]; hidden: number; latest: number }) {
  return (
    <section>
      <h3 className="text-[13px] font-medium text-ink-2">
        使用它的流程 <span className="font-mono">{usage.length + hidden}</span>
      </h3>
      {usage.length + hidden ? (
        <ul className="mt-1 divide-y divide-line">
          {usage.map((u) => (
            <li key={u.workflowId} className="flex items-baseline justify-between gap-3 py-2 text-[13.5px]">
              <span className="min-w-0 break-words text-ink">{u.name}</span>
              <span className="shrink-0 text-[12.5px] text-ink-3">
                {u.revision === null ? (
                  "生效版本没有使用"
                ) : (
                  <>
                    <span className="font-mono">r{u.revision}</span>
                    {u.revision < latest && (
                      <>
                        {" "}
                        可升级到 <span className="font-mono">r{latest}</span>
                      </>
                    )}
                  </>
                )}
              </span>
            </li>
          ))}
          {hidden > 0 && <HiddenWorkflows count={hidden} />}
        </ul>
      ) : (
        <p className="mt-1 text-[13px] text-ink-3">还没有流程使用</p>
      )}
    </section>
  );
}

const UPGRADE_GROUPS = [
  { key: "updated", label: "已升级", color: "green", hint: "草稿已改为最新修订；重新提交发布并通过审批后，正式运行才会使用。" },
  { key: "conflict", label: "没有升级：草稿刚被其他人改过", color: "yellow", hint: "再点一次升级就会按新的草稿处理。" },
  { key: "incompatible", label: "没有升级：参数不兼容", color: "red", hint: "打开流程，按最新修订改好参数后再升级。" },
] as const;

/** 一键升级的结果，分三类列出 */
export function SkillUpgradeSummary({ result }: { result: SkillUpgradeResult }) {
  const groups = UPGRADE_GROUPS.filter((g) => result[g.key].length);
  return (
    <div className="space-y-3" role="status" data-workflow-skill-upgrade>
      {!groups.length && <p className="text-[13px] text-ink-3">没有需要升级的草稿。</p>}
      {groups.map((g) => (
        <div key={g.key}>
          <Badge color={g.color}>
            {g.label} <span className="ml-1 font-mono">{result[g.key].length}</span>
          </Badge>
          <ul className="mt-1 divide-y divide-line border-y border-line">
            {result[g.key].map((w: SkillUpgradeResult["incompatible"][number] | SkillUpgradeResult["updated"][number]) => (
              <li key={w.workflowId} className="py-2 text-[13.5px]">
                <Link href={workflowHref(w.workflowId)} className="break-words text-ink hover:underline">
                  {w.name}
                </Link>
                {"reason" in w && <span className="ml-2 text-[12.5px] text-ink-3">{w.reason}</span>}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-ink-3">{g.hint}</p>
        </div>
      ))}
    </div>
  );
}

function UpgradeDrafts({ skillId, latest }: { skillId: string; latest: number }) {
  const { run, pending } = useAction();
  const [result, setResult] = useState<SkillUpgradeResult | null>(null);
  return (
    <section className="space-y-3">
      <ConfirmButton
        loading={pending}
        className="max-md:h-11 max-md:w-full"
        title={`把草稿升级到 r${latest}`}
        description="只改你能编辑的草稿，并固定在这个修订，之后有新修订要再次升级。已发布的版本不变，需要重新提交发布。"
        confirmText="升级"
        onConfirm={() => run(() => upgradeSkillInDraftsAction(skillId), { onSuccess: setResult })}
      >
        一键升级有权限的草稿
      </ConfirmButton>
      {result && <SkillUpgradeSummary result={result} />}
    </section>
  );
}

function Revisions({ skillId, options }: { skillId: string; options: SkillOptions }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let live = true;
    getWorkflowSkillHistoryAction(skillId)
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setLoaded(r));
    return () => {
      live = false;
    };
  }, [skillId, reloads]);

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
  const { latest, revisions, usage, hiddenUsage } = loaded.data;
  return (
    <div className="space-y-5">
      <Usage usage={usage} hidden={hiddenUsage} latest={latest} />
      {usage.length > 0 && <UpgradeDrafts skillId={skillId} latest={latest} />}
      <section>
        <h3 className="text-[13px] font-medium text-ink-2">修订</h3>
        <ul className="mt-1 divide-y divide-line" data-workflow-skill-revisions>
          {revisions.map((r) => (
            <li key={r.revision} className="flex items-start gap-3 py-3">
              <span className="w-10 shrink-0 font-mono text-[14px] font-medium leading-5 text-ink">r{r.revision}</span>
              <div className="min-w-0 flex-1">
                <div className="flex min-h-5 flex-wrap items-center gap-x-3 text-[12.5px] text-ink-3">
                  {r.createdBy && <span>{r.createdBy}</span>}
                  <span className="font-mono">{formatDateTime(r.createdAt)}</span>
                </div>
                <div className="mt-1.5 space-y-1 whitespace-pre-wrap text-[13px] text-ink-2 [overflow-wrap:anywhere]">
                  {r.content ? linesOf(r.content, options).map((line, i) => <p key={i}>{line}</p>) : <p>内容无法识别</p>}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export function SkillHistoryButton({ skill, options }: { skill: WorkflowSkillView; options: SkillOptions }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs">
          <History className="size-3.5" />
          历史
        </Button>
      </DialogTrigger>
      <DrawerContent
        title={`「${skill.name}」的修订历史`}
        description="查看历次修订与使用它的流程"
        header={
          <>
            <div className="truncate text-[17px] font-semibold tracking-[-0.015em] text-ink">{skill.name}</div>
            <p className="mt-1 text-[13px] text-ink-3">已发布的流程锁定在发布时的修订，重新发布并通过审批后才会升级。</p>
          </>
        }
      >
        <Revisions skillId={skill.id} options={options} />
      </DrawerContent>
    </Dialog>
  );
}
