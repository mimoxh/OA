"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogContent } from "@/components/ui/dialog";
import { Field, Select, Textarea } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { applyPatch, diffDefinitions } from "@/lib/workflow/core/patch";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import type { AgentOption } from "@/lib/workflow/definitions-shared";
import type { NodeLabels } from "@/lib/workflow/editor/node-catalog";
import { GENERATE_PROMPT_MAX, type EditResult, type GenerateResult } from "@/lib/workflow/generate-shared";
import { NodeList } from "../node-list";
import { PatchPreview } from "./patch-preview";

type Mode = "new" | "edit";
type Outcome = GenerateResult | EditResult | { ok: false; error: string };

async function request(workflowId: string, body: { agentId: string; prompt: string; definition?: WorkflowDefinition }, signal: AbortSignal): Promise<Outcome> {
  const res = await fetch(`/api/workflow/${encodeURIComponent(workflowId)}/generate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const json = (await res.json().catch(() => null)) as GenerateResult | EditResult | { error?: string } | null;
  if (res.ok && json && "ok" in json) return json;
  return { ok: false, error: (json && "error" in json && json.error) || "生成失败，请稍后重试" };
}

/**
 * 描述需求 → 预览 → 填入画布。只改当前画布，不保存；不合法的定义只列出问题，进不了画布。
 * 修改现有流程时服务端返回补丁，在这里应用到 definition（画布现有内容）上，先看差异再确认；select 为改动到的节点。
 */
export function GenerateDialog({ workflowId, definition, agents, labels, onApply, onClose }: { workflowId: string; definition: WorkflowDefinition; agents: readonly AgentOption[]; labels: NodeLabels; onApply: (definition: WorkflowDefinition, select: string[]) => void; onClose: () => void }) {
  // 只有开始和结束时多半是要从头画
  const [mode, setMode] = useState<Mode>(() => (definition.nodes.some((n) => n.type !== "start" && n.type !== "end") ? "edit" : "new"));
  const [prompt, setPrompt] = useState("");
  const [agentId, setAgentId] = useState(agents[0]?.id ?? "");
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const controller = useRef<AbortController | null>(null);
  // 关掉弹窗就中断模型请求
  useEffect(() => () => controller.current?.abort(), []);

  const generate = async () => {
    const current = new AbortController();
    controller.current = current;
    setPending(true);
    setOutcome(null);
    const result = await request(workflowId, { agentId, prompt, ...(mode === "edit" ? { definition } : {}) }, current.signal).catch((): Outcome => ({ ok: false, error: "网络错误，请稍后重试" }));
    if (current.signal.aborted) return;
    setPending(false);
    setOutcome(result);
  };
  const draft = useMemo(() => {
    if (!outcome?.ok) return null;
    if ("definition" in outcome) return { definition: outcome.definition, select: [], diff: null };
    const applied = applyPatch(definition, outcome.ops);
    if (!applied.ok) return null;
    const diff = diffDefinitions(definition, applied.definition);
    return { definition: applied.definition, select: [...diff.added, ...diff.updated.map((u) => u.after)].map((n) => n.id), diff };
  }, [outcome, definition]);

  return (
    <DialogContent
      size="lg"
      title="AI 生成"
      description={`${mode === "edit" ? "描述要改什么，由助手给出修改。没提到的节点保持原样。" : "描述想要的流程，由助手画出初稿。"}确认后填入画布，不会自动保存、发布或运行。`}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" form="workflow-generate" variant={draft ? "default" : "primary"} loading={pending} disabled={!prompt.trim() || !agentId}>
            {!pending && <Sparkles className="size-3.5" />}
            {outcome ? "重新生成" : "生成"}
          </Button>
          {draft && (
            <>
              {draft.diff && (
                <Button onClick={() => setOutcome(null)} data-generate-reject>
                  拒绝
                </Button>
              )}
              <Button variant="primary" onClick={() => onApply(draft.definition, draft.select)} data-generate-apply>
                {draft.diff ? "确认填入画布" : "填入画布"}
              </Button>
            </>
          )}
        </>
      }
    >
      <form
        id="workflow-generate"
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!pending) void generate();
        }}
      >
        {definition.nodes.length > 0 && (
          <SegmentedControl
            ariaLabel="生成方式"
            options={[
              { value: "edit", label: "修改现有流程" },
              { value: "new", label: "新建流程" },
            ]}
            value={mode}
            onChange={(next) => {
              // 正在生成的是另一种方式的结果
              if (pending) return;
              setMode(next);
              setOutcome(null);
            }}
          />
        )}
        <Field label={mode === "edit" ? "要改什么" : "需求"} required>
          <Textarea name="prompt" value={prompt} rows={5} maxLength={GENERATE_PROMPT_MAX} disabled={pending} placeholder={mode === "edit" ? "例如：在「新建任务」前加一步主管审批，没通过就结束" : "例如：填写客户反馈后，判断紧急程度；紧急的先由主管审批，再新建一条任务"} onChange={(e) => setPrompt(e.target.value)} />
        </Field>
        <Field label="助手" required hint={agents.length ? `描述和可选的动作、连接、工具名称${mode === "edit" ? "，以及现有流程的概要和相关节点的配置，" : ""}会发给这个助手的模型服务。` : "没有可用的助手。请先在「设置 · 我的机器人」里添加，暂不支持 Hermes 助手。"}>
          <Select name="agentId" value={agentId} disabled={pending || !agents.length} onChange={(e) => setAgentId(e.target.value)}>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.model ? `${a.name} · ${a.model}` : a.name}
              </option>
            ))}
          </Select>
        </Field>
      </form>
      <div aria-live="polite" className="pt-3 pb-2">
        {pending && <p className="text-[13px] text-ink-3">正在生成，通常需要几十秒。</p>}
        {draft?.diff ? <PatchPreview before={definition} after={draft.definition} diff={draft.diff} labels={labels} /> : outcome && <Result outcome={outcome} labels={labels} />}
      </div>
    </DialogContent>
  );
}

function Result({ outcome, labels }: { outcome: Outcome; labels: NodeLabels }) {
  if (outcome.ok && "definition" in outcome)
    return (
      <section aria-label="生成结果" data-generate-result="ok">
        <p className="border-b border-line pb-2 text-[13px] text-ink-2">
          共 <span className="font-mono">{outcome.definition.nodes.length}</span> 个节点。填入后会替换画布上现有的内容，可以撤销。
        </p>
        <NodeList definition={outcome.definition} labels={labels} />
      </section>
    );
  // 有补丁却走到这里：请求之后画布变了，补丁已经对不上
  if (outcome.ok || "error" in outcome)
    return (
      <p role="alert" className="text-[13px] text-tag-red-ink" data-generate-result="error">
        {outcome.ok ? "画布内容已经变化，这次修改不再适用，请重新生成" : outcome.error}
      </p>
    );
  return (
    <section aria-label="生成的问题" data-generate-result="invalid">
      <p className="border-b border-line pb-2 text-[13px] text-ink-2">
        模型给出的内容有 <span className="font-mono">{outcome.issues.length}</span> 处不合法，没有填入画布。可以换个说法或换个助手再试。
      </p>
      <ul className="divide-y divide-line">
        {outcome.issues.map((issue, i) => (
          <li key={i} className="flex items-baseline gap-2.5 py-2 text-[13px]">
            <Dot color="red" />
            <span className="min-w-0 flex-1 text-ink-2 [overflow-wrap:anywhere]">
              <span className="font-medium text-ink">{issue.where || "整个流程"}</span>：{issue.message}
              {issue.field && <span className="ml-2 font-mono text-[12px] text-ink-3">{issue.field}</span>}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
