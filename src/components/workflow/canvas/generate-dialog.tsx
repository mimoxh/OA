"use client";

import { useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogContent } from "@/components/ui/dialog";
import { Field, Select, Textarea } from "@/components/ui/input";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import type { AgentOption } from "@/lib/workflow/definitions-shared";
import type { NodeLabels } from "@/lib/workflow/editor/node-catalog";
import { GENERATE_PROMPT_MAX, type GenerateResult } from "@/lib/workflow/generate-shared";
import { NodeList } from "../node-list";

type Outcome = GenerateResult | { ok: false; error: string };

async function request(workflowId: string, body: { agentId: string; prompt: string }, signal: AbortSignal): Promise<Outcome> {
  const res = await fetch(`/api/workflow/${encodeURIComponent(workflowId)}/generate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const json = (await res.json().catch(() => null)) as GenerateResult | { error?: string } | null;
  if (res.ok && json && "ok" in json) return json;
  return { ok: false, error: (json && "error" in json && json.error) || "生成失败，请稍后重试" };
}

/** 描述需求 → 预览 → 填入画布。只改当前画布，不保存；不合法的定义只列出问题，进不了画布 */
export function GenerateDialog({ workflowId, agents, labels, onApply, onClose }: { workflowId: string; agents: readonly AgentOption[]; labels: NodeLabels; onApply: (definition: WorkflowDefinition) => void; onClose: () => void }) {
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
    const result = await request(workflowId, { agentId, prompt }, current.signal).catch((): Outcome => ({ ok: false, error: "网络错误，请稍后重试" }));
    if (current.signal.aborted) return;
    setPending(false);
    setOutcome(result);
  };
  const draft = outcome?.ok ? outcome.definition : null;

  return (
    <DialogContent
      size="lg"
      title="AI 生成"
      description="描述想要的流程，由助手画出初稿。确认后填入画布，不会自动保存、发布或运行。"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" form="workflow-generate" variant={draft ? "default" : "primary"} loading={pending} disabled={!prompt.trim() || !agentId}>
            {!pending && <Sparkles className="size-3.5" />}
            {outcome ? "重新生成" : "生成"}
          </Button>
          {draft && (
            <Button variant="primary" onClick={() => onApply(draft)} data-generate-apply>
              填入画布
            </Button>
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
        <Field label="需求" required>
          <Textarea name="prompt" value={prompt} rows={5} maxLength={GENERATE_PROMPT_MAX} disabled={pending} placeholder="例如：填写客户反馈后，判断紧急程度；紧急的先由主管审批，再新建一条任务" onChange={(e) => setPrompt(e.target.value)} />
        </Field>
        <Field label="助手" required hint={agents.length ? "描述和可选的动作、连接、工具名称会发给这个助手的模型服务。" : "没有可用的助手。请先在「设置 · 我的机器人」里添加，暂不支持 Hermes 助手。"}>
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
        {outcome && <Result outcome={outcome} labels={labels} />}
      </div>
    </DialogContent>
  );
}

function Result({ outcome, labels }: { outcome: Outcome; labels: NodeLabels }) {
  if (outcome.ok)
    return (
      <section aria-label="生成结果" data-generate-result="ok">
        <p className="border-b border-line pb-2 text-[13px] text-ink-2">
          共 <span className="font-mono">{outcome.definition.nodes.length}</span> 个节点。填入后会替换画布上现有的内容，可以撤销。
        </p>
        <NodeList definition={outcome.definition} labels={labels} />
      </section>
    );
  if ("error" in outcome)
    return (
      <p role="alert" className="text-[13px] text-tag-red-ink" data-generate-result="error">
        {outcome.error}
      </p>
    );
  return (
    <section aria-label="生成的问题" data-generate-result="invalid">
      <p className="border-b border-line pb-2 text-[13px] text-ink-2">
        模型给出的流程有 <span className="font-mono">{outcome.issues.length}</span> 处不合法，没有填入画布。可以换个说法或换个助手再试。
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
