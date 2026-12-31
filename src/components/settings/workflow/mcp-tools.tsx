"use client";

import { useState } from "react";
import { PlugZap, Wrench } from "lucide-react";
import { setWorkflowMcpToolAction, testWorkflowMcpServerAction } from "@/app/(app)/settings/workflow/actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Select } from "@/components/ui/input";
import { Properties, Property } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { MCP_EFFECTS, MCP_EFFECT_LABELS, MCP_TRANSPORT_LABELS, type McpEffect, type McpTestResult, type WorkflowMcpServerView, type WorkflowMcpToolView } from "@/lib/workflow/connect/mcp-shared";

const Num = ({ children }: { children: number | string }) => <span className="font-mono">{children}</span>;

const SHOWN_HINTS = 20;

function TestResult({ result: r }: { result: McpTestResult }) {
  if (!r.ok) {
    return (
      <Properties>
        <Property label="结果">
          <Badge color="red">连接失败</Badge>
        </Property>
        <Property label="原因">
          <span className="break-words">{r.error}</span>
        </Property>
        <Property label="耗时">
          <Num>{`${r.durationMs} ms`}</Num>
        </Property>
      </Properties>
    );
  }
  const notes = [
    r.added > 0 && `新增 ${r.added} 个，默认停用`,
    r.changed > 0 && `${r.changed} 个定义有变化，已停用等待重新确认`,
    r.missing > 0 && `${r.missing} 个对方已不再提供`,
    r.skipped > 0 && `略过 ${r.skipped} 个名称或定义不合格的`,
    !r.complete && "工具过多，没有全部列出",
  ].filter(Boolean);
  const hinted = r.readOnlyHints;
  return (
    <Properties>
      <Property label="结果">
        <Badge color="green">连接成功</Badge>
      </Property>
      <Property label="传输方式">{MCP_TRANSPORT_LABELS[r.transport]}</Property>
      <Property label="协议版本">
        <Num>{r.protocolVersion}</Num>
      </Property>
      <Property label="工具数">
        <Num>{r.toolCount}</Num>
      </Property>
      <Property label="耗时">
        <Num>{`${r.durationMs} ms`}</Num>
      </Property>
      {notes.length > 0 && <Property label="工具变化">{notes.join("；")}</Property>}
      {hinted.length > 0 && (
        <Property label="对方自称只读">
          <span className="break-all font-mono text-[12.5px]">{hinted.slice(0, SHOWN_HINTS).join("  ")}</span>
          {hinted.length > SHOWN_HINTS && (
            <>
              {" "}
              等 <Num>{hinted.length}</Num> 个
            </>
          )}
          <span className="mt-0.5 block text-xs text-ink-3">仅供参考，不会自动改标注，请自行核实。</span>
        </Property>
      )}
    </Properties>
  );
}

export function TestMcpServerButton({ server }: { server: WorkflowMcpServerView }) {
  const { run, pending } = useAction();
  const [result, setResult] = useState<McpTestResult | null>(null);
  return (
    <>
      <Button variant="ghost" size="xs" loading={pending} onClick={() => run(() => testWorkflowMcpServerAction(server.id), { onSuccess: setResult })}>
        <PlugZap className="size-3.5" />
        测试连接
      </Button>
      <Dialog open={!!result} onOpenChange={(open) => !open && setResult(null)}>
        <DialogContent title={`测试「${server.name}」`}>{result && <TestResult result={result} />}</DialogContent>
      </Dialog>
    </>
  );
}

function ToolRow({ tool: t }: { tool: WorkflowMcpToolView }) {
  const { run, pending } = useAction();
  // 保存后页面刷新前先显示新的选择，失败则恢复
  const [picked, setPicked] = useState<{ enabled: boolean; effect: McpEffect } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const { enabled, effect } = picked ?? t;
  const save = async (patch: { enabled?: boolean; effect?: McpEffect }) => {
    const next = { enabled, effect, ...patch };
    setPicked(next);
    const r = await run(() => setWorkflowMcpToolAction(t.id, { ...next, schemaHash: t.schemaHash }), { success: "工具设置已保存" });
    if (!r.ok) setPicked(null);
  };
  return (
    <li className="flex items-start gap-3 border-b border-line py-3 last:border-b-0 max-md:flex-col max-md:gap-2" data-workflow-mcp-tool={t.name}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="break-all font-mono text-[13px] font-medium text-ink">{t.name}</span>
          {t.missing && <Badge color="orange">对方已不再提供</Badge>}
        </div>
        {t.description && <p className="mt-1 line-clamp-3 break-words text-[13px] text-ink-2">{t.description}</p>}
        <p className="mt-1 break-all text-xs text-ink-3">
          参数 <span className="font-mono">{t.params.length ? t.params.map((p) => `${p.name}${p.required ? "*" : ""}`).join("  ") : "无"}</span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <Select aria-label={`${t.name} 的读写标注`} className="w-24" value={effect} disabled={pending} onChange={(e) => (e.target.value === "READ" ? setConfirming(true) : void save({ effect: "WRITE" }))}>
          {MCP_EFFECTS.map((e) => (
            <option key={e} value={e}>
              {MCP_EFFECT_LABELS[e]}
            </option>
          ))}
        </Select>
        <Checkbox label="启用" checked={enabled} disabled={pending || (t.missing && !enabled)} onChange={(e) => save({ enabled: e.target.checked })} />
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          danger
          title={`把「${t.name}」标为只读？`}
          description="只读工具在试运行时会真实调用，中断后会自动重试，发布审批单也不会列出。如果它其实会修改数据，就可能重复写入。请先核实工具的实际行为，拿不准就保留写入。"
          confirmText="确认只读"
          onConfirm={() => save({ effect: "READ" })}
        />
      </div>
    </li>
  );
}

export function McpToolsButton({ server }: { server: WorkflowMcpServerView }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs">
          <Wrench className="size-3.5" />
          工具
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        unsaved="discard"
        title={`「${server.name}」的工具`}
        description="名称、描述与参数由对方提供，请核对后逐个启用。会修改数据的标为写入，发布审批时会逐项列出；拿不准就保留写入。带 * 的参数必填。"
      >
        {server.tools.length ? (
          <ul>
            {server.tools.map((t) => (
              <ToolRow key={t.id} tool={t} />
            ))}
          </ul>
        ) : (
          <p className="py-8 text-center text-[13.5px] text-ink-3">还没有工具，测试连接后会同步到这里</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
