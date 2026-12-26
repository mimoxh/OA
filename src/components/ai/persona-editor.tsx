"use client";

import { useId, useState } from "react";
import { Eraser } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import { HERMES_PERSONA_MAX, HERMES_PERSONA_PRESETS, personaLength } from "@/lib/ai/persona";
import { setHermesPersonaAction } from "@/app/(app)/messages/ai-actions";
import { useTextareaVoice, VoiceInputButton } from "@/components/im/voice-input-button";

/** Hermes 助手人设编辑：多行输入、字数统计、清空与预设模板（设置页表单与聊天页弹窗共用） */
export function PersonaEditor({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const inputId = useId();
  const count = personaLength(value);
  const over = count > HERMES_PERSONA_MAX;
  const voice = useTextareaVoice(inputId, value, onChange);
  return (
    <div className="min-w-0" data-persona-editor>
      <div className="relative mb-1 flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-xs font-medium text-ink-2">
          人设提示词
        </label>
        <span className="flex-1" />
        <VoiceInputButton onText={voice.onText} disabled={disabled} className="p-1" barClassName="bottom-auto top-full mb-0 mt-1" />
        <button
          type="button"
          disabled={disabled || !value}
          onClick={() => onChange("")}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-ink-3 hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40"
        >
          <Eraser className="size-3.5" />
          清空
        </button>
      </div>
      <div className="mb-1.5 flex flex-wrap gap-1.5" role="group" aria-label="人设模板">
        {HERMES_PERSONA_PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            disabled={disabled}
            title={p.prompt}
            onClick={() => onChange(p.prompt)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs transition-colors duration-instant disabled:opacity-50",
              value.trim() === p.prompt ? "border-accent bg-accent-soft text-accent" : "border-line bg-canvas text-ink-2 hover:bg-hover",
            )}
          >
            {p.label}
          </button>
        ))}
      </div>
      <Textarea
        id={inputId}
        onFocus={voice.onFocus}
        rows={6}
        value={value}
        disabled={disabled}
        aria-invalid={over || undefined}
        placeholder="例如：你是公司的技术顾问，回答专业、简洁，必要时给出示例。留空则沿用 Hermes profile 自身的人设。"
        onChange={(e) => onChange(e.target.value)}
        className="w-full resize-y"
      />
      <div className="mt-1 flex items-start justify-between gap-3 text-xs">
        <span className="min-w-0 text-ink-3">每次对话都会作为 system 消息发送给 Hermes；只影响这个助手，同一 profile 下的其他助手不受影响。</span>
        <span className={cn("shrink-0 tabular-nums", over ? "text-danger" : "text-ink-3")} data-persona-count>
          {count}/{HERMES_PERSONA_MAX}
        </span>
      </div>
    </div>
  );
}

/** 聊天页快捷入口：修改当前 Hermes 助手的人设 */
export function HermesPersonaDialog({
  open,
  onOpenChange,
  botUserId,
  name,
  personaPrompt,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botUserId: string;
  name: string;
  personaPrompt: string | null;
  onSaved: (personaPrompt: string | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && <PersonaForm botUserId={botUserId} name={name} initial={personaPrompt ?? ""} onDone={() => onOpenChange(false)} onSaved={onSaved} />}
    </Dialog>
  );
}

function PersonaForm({
  botUserId,
  name,
  initial,
  onDone,
  onSaved,
}: {
  botUserId: string;
  name: string;
  initial: string;
  onDone: () => void;
  onSaved: (personaPrompt: string | null) => void;
}) {
  const { run, pending } = useAction();
  const [value, setValue] = useState(initial);
  const over = personaLength(value) > HERMES_PERSONA_MAX;
  return (
    <DialogContent
      title={`「${name}」的人设`}
      description="保存后从下一条消息起生效，已有对话记忆会保留；仅影响这个助手。"
      footer={
        <>
          <Button size="md" disabled={pending} onClick={onDone}>
            取消
          </Button>
          <Button
            variant="primary"
            size="md"
            loading={pending}
            disabled={over}
            data-testid="persona-save"
            onClick={() =>
              void run(() => setHermesPersonaAction({ botUserId, personaPrompt: value }), {
                refresh: false,
                success: value.trim() ? "人设已保存" : "人设已清除",
                onSuccess: (r) => {
                  onSaved(r.personaPrompt);
                  onDone();
                },
              })
            }
          >
            保存
          </Button>
        </>
      }
    >
      <PersonaEditor value={value} onChange={setValue} disabled={pending} />
    </DialogContent>
  );
}
