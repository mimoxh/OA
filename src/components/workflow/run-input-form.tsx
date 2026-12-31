"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { DialogContent } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { inputControl, parseInputText } from "@/lib/workflow/editor/run-input";

export type StartField = Extract<WorkflowNode, { type: "start" }>["config"]["fields"][number];

/** 运行前填写开始节点的输入 */
export function RunInputForm({ title, description, fields, pending, texts, onTexts, onCancel, onSubmit }: { title: string; description: string; fields: readonly StartField[]; pending: boolean; texts: Record<string, string>; onTexts: (t: Record<string, string>) => void; onCancel: () => void; onSubmit: (input: Record<string, unknown>) => void }) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = () => {
    const input: Record<string, unknown> = {};
    const found: Record<string, string> = {};
    for (const f of fields) {
      const r = parseInputText(f.type, texts[f.key] ?? "");
      if ("error" in r) found[f.key] = r.error;
      else if (r.value !== undefined) input[f.key] = r.value;
      else if (f.required) found[f.key] = "必填";
    }
    setErrors(found);
    if (!Object.keys(found).length) onSubmit(input);
  };
  return (
    <DialogContent
      title={title}
      description={description}
      footer={
        <>
          <Button onClick={onCancel}>取消</Button>
          <Button variant="primary" type="submit" form="workflow-run-input" loading={pending}>
            开始
          </Button>
        </>
      }
    >
      <form
        id="workflow-run-input"
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {fields.map((f) => {
          const control = inputControl(f.type);
          const props = { name: f.key, value: texts[f.key] ?? "", "aria-invalid": !!errors[f.key], onChange: (e: { target: { value: string } }) => onTexts({ ...texts, [f.key]: e.target.value }) };
          return (
            <Field key={f.key} label={f.label?.trim() || f.key} required={f.required} hint={errors[f.key] ? <span className="text-tag-red-ink">{errors[f.key]}</span> : control === "lines" ? "每行一项" : control === "json" ? "填写 JSON" : undefined}>
              {control === "boolean" ? (
                <Select {...props}>
                  <option value="">请选择</option>
                  <option value="true">是</option>
                  <option value="false">否</option>
                </Select>
              ) : control === "text" || control === "number" ? (
                <Input {...props} inputMode={control === "number" ? "decimal" : undefined} />
              ) : (
                <Textarea {...props} rows={4} spellCheck={false} className="font-mono text-[13px]" />
              )}
            </Field>
          );
        })}
      </form>
    </DialogContent>
  );
}
