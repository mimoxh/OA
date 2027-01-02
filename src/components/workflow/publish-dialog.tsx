"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Loader2, Send } from "lucide-react";
import { previewWorkflowPublishAction, submitWorkflowVersionAction } from "@/app/(app)/workflows/actions";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { DialogContent } from "@/components/ui/dialog";
import { Checkbox, Field, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import { PUBLISH_NOTE_MAX, REVIEW_FIELD, UNATTENDED_RULES, dependencyLabel } from "@/lib/workflow/publish-shared";
import { TIER_BASIS, type PublishMode } from "@/lib/workflow/publish-tier";
import { ReviewList } from "./review-list";
import { SideEffectList } from "./side-effect-list";

type Preview = Awaited<ReturnType<typeof previewWorkflowPublishAction>>;
type Target = Parameters<typeof previewWorkflowPublishAction>[0]["target"];

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="contents">
    <dt className="text-ink-3">{label}</dt>
    <dd className="min-w-0 text-ink">{children}</dd>
  </div>
);
const Heading = ({ children }: { children: ReactNode }) => <h3 className="mb-2 text-[13.5px] font-semibold text-ink">{children}</h3>;

const DONE: Record<PublishMode, string> = { review: "已提交审批，通过后生效", exempt: "已发布，新版本立即生效", rollback: "已回滚，新版本立即生效" };
const SUBMIT: Record<PublishMode, string> = { review: "提交审批", exempt: "直接发布", rollback: "直接回滚" };
const VERDICT: Record<PublishMode, { text: string; dot: string }> = {
  review: { text: "需要审批", dot: "bg-[var(--dot-amber)]" },
  exempt: { text: "免审，提交后立即生效", dot: "bg-[var(--dot-teal)]" },
  rollback: { text: "回滚例外，提交后立即生效", dot: "bg-[var(--dot-teal)]" },
};

/** 提交发布与回滚共用：都生成新版本，按判级送审或直接生效。挂载即加载，放在 Dialog 里打开时才挂载 */
export function PublishDialog({ workflowId, name, target, onClose, onSubmitted }: { workflowId: string; name: string; target: Target; onClose: () => void; onSubmitted?: () => void }) {
  const { run, pending } = useAction();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [note, setNote] = useState("");
  const [agreed, setAgreed] = useState(false);
  // target 每次渲染都是新对象，按内容判断要不要重新加载
  const key = JSON.stringify(target);

  useEffect(() => {
    let live = true;
    previewWorkflowPublishAction({ workflowId, target: JSON.parse(key) as Target })
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setPreview(r));
    return () => {
      live = false;
    };
  }, [workflowId, key]);

  const p = preview?.ok ? preview.data : null;
  const mode = p?.tier.mode ?? "review";
  const submit = async () => {
    const r = await run(() => submitWorkflowVersionAction({ workflowId, target, note, expectedMode: mode }), { success: DONE[mode] });
    if (!r.ok) return;
    onSubmitted?.();
    onClose();
  };

  return (
    <DialogContent
      size="xl"
      className="max-w-3xl"
      title={"versionId" in target ? `回滚「${name}」` : `提交发布「${name}」`}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={!p || !agreed} loading={pending} onClick={() => void submit()}>
            {!pending && <Send className="size-3.5" />}
            {SUBMIT[mode]}
          </Button>
        </>
      }
    >
      {!preview && <Loader2 className="size-4 animate-spin text-ink-3" aria-label="加载中" />}
      {preview && !preview.ok && (
        <p role="alert" className="pb-2 text-[13.5px] text-tag-red-ink">
          {preview.error}
        </p>
      )}
      {p && (
        <div data-publish-dialog data-publish-mode={mode}>
          <section className="mb-5 border-b border-line pb-4" data-publish-tier>
            <p className="flex items-center gap-2 text-[14px] font-semibold text-ink">
              <span className={cn("size-[7px] shrink-0 rounded-full", VERDICT[mode].dot)} aria-hidden />
              {VERDICT[mode].text}
            </p>
            {mode === "review" ? (
              <ul className="mt-2 space-y-1 text-[13px] text-ink-2" data-publish-reasons>
                {p.tier.reasons.map((r, i) => (
                  <li key={i} className="[overflow-wrap:anywhere]">
                    <span className="font-medium text-ink">{r.nodeName}</span>：{r.text}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1.5 text-[13px] text-ink-2">{TIER_BASIS[mode]}。版本内容与说明会照常留档，可以随时回滚。</p>
            )}
          </section>
          <div className="grid gap-x-7 gap-y-5 md:grid-cols-2">
            <div className="min-w-0">
              <dl className="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-2.5 text-[13.5px]">
                <Row label="版本">
                  <span className="font-mono">
                    {p.currentVersion === null ? "" : `v${p.currentVersion} → `}v{p.nextVersion}
                  </span>
                  {p.currentVersion === null && <span className="ml-2 text-ink-3">首次发布</span>}
                  {p.rollbackFrom !== null && (
                    <span className="mt-0.5 block text-[12.5px] text-ink-3">
                      内容与 <span className="font-mono">v{p.rollbackFrom}</span> 相同，不改动草稿
                    </span>
                  )}
                </Row>
                <Row label="运行身份">
                  <span className="flex items-center gap-2">
                    <Avatar name={p.runAs.name} color={p.runAs.avatarColor} size={20} />
                    <span className="min-w-0 truncate">{p.runAs.name}（提交发布的人）</span>
                  </span>
                  <span className="mt-0.5 block text-[12.5px] text-ink-3">固定在这个版本上，不能选择他人</span>
                </Row>
                {mode === "review" && (
                  <Row label="审批">
                    {p.steps.map((s, i) => (
                      <span key={i} className="block">
                        {s.name} · {s.approvers.join("、") || "没有可用的审批人"}
                      </span>
                    ))}
                    <span className="mt-0.5 block text-[12.5px] text-ink-3">步骤可在「流程管理」调整</span>
                  </Row>
                )}
              </dl>
              <Field label="这次改了什么" className="mt-4">
                <Textarea value={note} maxLength={PUBLISH_NOTE_MAX} rows={3} onChange={(e) => setNote(e.target.value)} />
              </Field>
            </div>
            <div className="min-w-0 border-line max-md:border-t max-md:pt-4 md:border-l md:pl-7">
              <Heading>
                有副作用的操作 <span className="font-mono font-normal text-ink-3">{p.sideEffects.length}</span>
              </Heading>
              {p.sideEffects.length ? <SideEffectList items={p.sideEffects} /> : <p className="text-[13.5px] text-ink-2">没有。这个版本只读取数据，不写入也不调用外部写接口。</p>}
              {p.contents.length > 0 && (
                <div className="mt-4 border-t border-line pt-4">
                  <Heading>{REVIEW_FIELD.label}</Heading>
                  <ReviewList items={p.contents} />
                </div>
              )}
              <div className="mt-4 border-t border-line pt-4">
                <Heading>无人值守时</Heading>
                <ul className="space-y-1 text-[13px] text-ink-2">
                  {UNATTENDED_RULES.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </div>
              {p.dependencies.length > 0 && (
                <div className="mt-4 border-t border-line pt-4">
                  <Heading>锁定的能力</Heading>
                  <ul className="space-y-1.5 text-[13.5px]">
                    {p.dependencies.map((d) => {
                      const { name, detail } = dependencyLabel(d);
                      return (
                        <li key={`${name}|${detail}`} className="flex items-baseline justify-between gap-3">
                          <span className="min-w-0 truncate text-ink">{name}</span>
                          <span className="shrink-0 font-mono text-[12.5px] text-ink-3">{detail}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          </div>
          <p className="mt-5 text-[13px] text-ink-3">每个节点执行前都会重新检查你的账号、权限、数据范围和应用开关。你离职或失去权限后，触发会自动停用，并通知流程所有者。</p>
          <Checkbox className="mt-3 pb-1" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} label="我知道这个版本会以我的权限运行" />
        </div>
      )}
    </DialogContent>
  );
}
