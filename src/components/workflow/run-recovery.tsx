"use client";

/** 运行详情里的重跑按钮，与「结果不明」节点的处置 */
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RotateCcw, StepForward } from "lucide-react";
import { rerunWorkflowAction, resolveUnknownNodeAction } from "@/app/(app)/workflows/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Checkbox, Field, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import type { RerunMode, RunDetail, UnknownDecision, UnknownNode } from "@/lib/workflow/definitions-shared";
import { workflowHref } from "@/lib/workflow/href";
import { roundOf } from "./run-detail";

const runHref = (run: RunDetail, id: string) => workflowHref(run.workflowId, id);

const RERUN_TEXT: Record<RerunMode, { title: string; description: string; confirm: string | null }> = {
  from_failed: { title: "断点重跑", description: "新建一次运行，从失败的节点继续。已成功的节点沿用原来的结果，不会再执行。", confirm: null },
  full: { title: "整流程重跑", description: "新建一次运行，用原来的输入从开始节点重新执行全部节点。", confirm: "我知道已经成功的写入和外部调用会再执行一次" },
};

export function RerunButtons({ run }: { run: RunDetail }) {
  const [mode, setMode] = useState<RerunMode | null>(null);
  const { fromFailed, full } = run.recover;
  return (
    <>
      {full && (
        <Button className="max-md:h-11" onClick={() => setMode("full")} data-rerun-button="full">
          <RotateCcw className="size-3.5" />
          整流程重跑
        </Button>
      )}
      {fromFailed && (
        <Button variant="primary" className="max-md:h-11" onClick={() => setMode("from_failed")} data-rerun-button="from_failed">
          <StepForward className="size-3.5" />
          断点重跑
        </Button>
      )}
      <Dialog open={!!mode} onOpenChange={(open) => !open && setMode(null)}>
        {mode && <RerunDialog run={run} mode={mode} onClose={() => setMode(null)} />}
      </Dialog>
    </>
  );
}

function RerunDialog({ run, mode, onClose }: { run: RunDetail; mode: RerunMode; onClose: () => void }) {
  const router = useRouter();
  const { run: act, pending } = useAction();
  const [agreed, setAgreed] = useState(false);
  const text = RERUN_TEXT[mode];
  const submit = async () => {
    const r = await act(() => rerunWorkflowAction({ runId: run.id, mode }), { success: "已开始重跑", refresh: false });
    if (!r.ok) return;
    onClose();
    router.push(runHref(run, r.data.id));
  };
  return (
    <DialogContent
      size="sm"
      title={text.title}
      description={text.description}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={!!text.confirm && !agreed} loading={pending} onClick={() => void submit()}>
            {text.title}
          </Button>
        </>
      }
    >
      <p className="text-[13px] text-ink-3">仍用原来的版本和运行身份，开始前会重新检查这个身份的权限。</p>
      {text.confirm && <Checkbox className="mt-3 pb-1" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} label={text.confirm} />}
    </DialogContent>
  );
}

const NodeName = ({ node }: { node: UnknownNode }) => (
  <>
    {node.title}
    {node.iterationKey && (
      <span className="ml-1.5 text-[12px] text-ink-3">
        第 <span className="font-mono">{roundOf(node.iterationKey)}</span> 轮
      </span>
    )}
  </>
);

/** 等待处置的节点。请求已发出但没有结果，只能由人到对方系统核对 */
export function UnknownNodes({ run, onResolved }: { run: RunDetail; onResolved: () => Promise<void> }) {
  const [picked, setPicked] = useState<{ node: UnknownNode; decision: UnknownDecision } | null>(null);
  const nodes = run.recover.unknown;
  if (!nodes.length) return null;
  return (
    <section aria-label="结果不明的节点" className="border-b border-line py-3" data-unknown-nodes>
      <p className="text-[13px] text-ink-2">以下节点可能已经生效。请先到对方系统核对，再选择处置方式{nodes.length > 1 && "，全部处置后才会继续运行"}。</p>
      <ul className="mt-1 divide-y divide-line">
        {nodes.map((node) => (
          <li key={node.id} className="flex flex-wrap items-center gap-2 py-2" data-unknown-node={node.id}>
            <span className="min-w-0 flex-1 break-words text-[13.5px] text-ink max-md:basis-full">
              <NodeName node={node} />
            </span>
            <Button className="max-md:h-11" onClick={() => setPicked({ node, decision: "effective" })} data-decision="effective">
              标记为已生效
            </Button>
            <Button className="max-md:h-11" onClick={() => setPicked({ node, decision: "retry" })} data-decision="retry">
              确认未生效并重试
            </Button>
          </li>
        ))}
      </ul>
      <Dialog open={!!picked} onOpenChange={(open) => !open && setPicked(null)}>
        {picked && <DecisionDialog key={picked.node.id} run={run} {...picked} onClose={() => setPicked(null)} onResolved={onResolved} />}
      </Dialog>
    </section>
  );
}

const DECISION_TEXT: Record<UnknownDecision, { title: string; description: string; agree: string; submit: string }> = {
  effective: { title: "标记为已生效", description: "不再执行这个节点，直接继续后面的节点。", agree: "我已核对，操作确实已经生效", submit: "标记并继续" },
  retry: { title: "确认未生效并重试", description: "重新执行这个节点，再继续后面的节点。重跑会使用新的幂等键，请确认目标系统确实未生效，否则会造成重复。", agree: "我已核对，操作确实没有生效", submit: "重试并继续" },
};

function DecisionDialog({ run, node, decision, onClose, onResolved }: { run: RunDetail; node: UnknownNode; decision: UnknownDecision; onClose: () => void; onResolved: () => Promise<void> }) {
  const router = useRouter();
  const { run: act, pending } = useAction();
  const [agreed, setAgreed] = useState(false);
  const [output, setOutput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const text = DECISION_TEXT[decision];
  const submit = async () => {
    let value: unknown;
    try {
      value = output.trim() ? JSON.parse(output) : undefined;
    } catch {
      return setError("不是合法的 JSON");
    }
    const r = await act(() => resolveUnknownNodeAction({ runId: run.id, nodeRunId: node.id, decision, output: value }), { success: "已处置", refresh: false });
    if (!r.ok) return;
    onClose();
    if (r.data.runId) router.push(runHref(run, r.data.runId));
    else await onResolved();
  };
  return (
    <DialogContent
      title={text.title}
      description={text.description}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={!agreed} loading={pending} onClick={() => void submit()}>
            {text.submit}
          </Button>
        </>
      }
    >
      <p className="break-words text-[13.5px] text-ink">
        节点：
        <NodeName node={node} />
      </p>
      {decision === "effective" && (
        <Field label="节点输出（JSON）" className="mt-3" hint={error ? <span className="text-tag-red-ink">{error}</span> : "可以不填。后面的节点如果引用了它的输出，不填会执行失败。"}>
          <Textarea
            value={output}
            rows={4}
            spellCheck={false}
            aria-invalid={!!error}
            className="font-mono text-[13px]"
            onChange={(e) => {
              setOutput(e.target.value);
              setError(null);
            }}
          />
        </Field>
      )}
      <Checkbox className="mt-3 pb-1" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} label={text.agree} />
    </DialogContent>
  );
}
