"use client";

import { useId } from "react";
import { Checkbox, Label, Textarea } from "@/components/ui/input";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { ListField, TextField, freshName } from "./fields";

type HttpConfig = Extract<WorkflowNode, { type: "http" }>["config"];
type Patch = Partial<Pick<HttpConfig, "statusBranches" | "simulation">>;

/** HTTP 节点的状态码分支与试运行的模拟响应。field 决定撤销时哪些输入并为一步 */
export function HttpBranchFields({ config, onChange }: { config: HttpConfig; onChange: (patch: Patch, field: string) => void }) {
  const { method, statusBranches, simulation } = config;
  const bodyId = useId();
  const write = method !== "GET";
  return (
    <>
      <div>
        <Checkbox label="按状态码分支" checked={!!statusBranches} className="text-[13px]" onChange={(e) => onChange({ statusBranches: e.target.checked ? [] : undefined }, "statusBranches")} />
        <p className="mt-1 text-xs text-ink-3">
          {statusBranches ? "开启后，非 2xx 不再算运行失败，也不会触发失败通知。需要提醒时，在对应的出口后面自己加步骤。" : "关闭时，对方返回非 2xx 就算这一步失败。"}
        </p>
      </div>
      {statusBranches && (
        <>
          <ListField
            label="状态码"
            field="config.statusBranches"
            items={statusBranches}
            onChange={(next) => onChange({ statusBranches: next }, "statusBranches")}
            create={() => ({ id: freshName("status", statusBranches.map((b) => b.id)), status: "" })}
            addLabel="添加状态码"
            itemLabel={(b, i) => `状态码 ${b.status || i + 1}`}
          >
            {(b, set, i) => (
              <TextField field={`config.statusBranches.${i}.status`} label="状态码" hideLabel mono placeholder="404 或 4xx" maxLength={3} value={b.status} onChange={(status) => set({ ...b, status: status.trim().toLowerCase() })} />
            )}
          </ListField>
          <p className="text-xs text-ink-3">
            2xx 走「成功」，404 这样的状态码优先于 4xx，都不匹配走「其他」。
            {write ? "502、504 无法确定请求是否生效，仍按「结果不明」停下，不进入分支。" : "429、503 会先重试 2 次，仍失败才进入分支。"}
          </p>
        </>
      )}
      <div>
        <Checkbox
          label="试运行时使用模拟响应"
          checked={!!simulation}
          className="text-[13px]"
          onChange={(e) => onChange({ simulation: e.target.checked ? { status: statusBranches ? 404 : 200, body: "" } : undefined }, "simulation")}
        />
        <p className="mt-1 text-xs text-ink-3">{write ? "试运行不会发出请求，默认当作返回 200、没有正文。" : "试运行默认真实请求；勾选后不发请求，直接使用下面的内容。"}正式运行不受影响。</p>
      </div>
      {simulation && (
        <>
          <TextField
            field="config.simulation.status"
            label="模拟状态码"
            required
            mono
            maxLength={3}
            placeholder="404"
            value={simulation.status ? String(simulation.status) : ""}
            onChange={(v) => onChange({ simulation: { ...simulation, status: Number(v.replace(/\D/g, "")) } }, "simulation.status")}
          />
          <div>
            <label htmlFor={bodyId}>
              <Label>模拟正文</Label>
            </label>
            <Textarea
              id={bodyId}
              data-wf-field="config.simulation.body"
              rows={4}
              spellCheck={false}
              placeholder={'{"message": "工单不存在"}'}
              className="block font-mono text-[13px]"
              value={simulation.body}
              onChange={(e) => onChange({ simulation: { ...simulation, body: e.target.value } }, "simulation.body")}
            />
            <p className="mt-1 text-xs text-ink-3">按原样使用，不计算变量。是合法 JSON 时后面的节点可以引用它的字段，否则当作文字。</p>
          </div>
        </>
      )}
    </>
  );
}
