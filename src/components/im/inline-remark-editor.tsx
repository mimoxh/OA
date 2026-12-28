"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { setContactRemarkAction } from "@/app/(app)/messages/actions";
import { remarkDraft, remarkKeyIntent } from "@/lib/im/remark-text";
import { CONTACT_REMARK_MAX } from "@/lib/im/types";
import { cn } from "@/lib/utils";
import { applyRemark } from "./store";

/**
 * 资料卡上的行内备注编辑：点击名字进入编辑，Enter / 保存按钮提交，Esc / 取消按钮放弃。
 * 失焦不自动保存，避免点「取消」时先触发保存。
 */
export function InlineRemarkEditor({
  targetId,
  name,
  remark,
  editing,
  onEditingChange,
  onSaved,
  className,
  nameClassName,
}: {
  targetId: string;
  /** 对方原名 */
  name: string;
  remark: string | null;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  /** 保存成功后（已更新 IM 本地状态） */
  onSaved?: (remark: string | null) => void;
  className?: string;
  /** 名字的字号等样式 */
  nameClassName?: string;
}) {
  if (editing) {
    return <RemarkInlineForm targetId={targetId} remark={remark} onDone={() => onEditingChange(false)} onSaved={onSaved} className={className} />;
  }
  return (
    <button
      type="button"
      onClick={() => onEditingChange(true)}
      title={remark ? "点击修改备注" : "点击添加备注"}
      aria-label={remark ? `修改备注：${remark}` : `给 ${name} 添加备注`}
      data-testid="remark-inline-trigger"
      className={cn(
        "group -mx-1.5 flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left transition-colors duration-instant hover:bg-hover focus-visible:bg-hover focus-visible:outline-none",
        className,
      )}
    >
      <span className={cn("min-w-0 truncate text-[15px] font-medium text-ink", nameClassName)} data-remark-display>
        {remark || name}
      </span>
      {!remark && <span className="shrink-0 text-xs text-ink-3 transition-colors group-hover:text-accent">添加备注</span>}
      <Pencil className="size-3.5 shrink-0 text-ink-3 opacity-60 transition-opacity group-hover:text-accent group-hover:opacity-100" aria-hidden />
    </button>
  );
}

function RemarkInlineForm({
  targetId,
  remark,
  onDone,
  onSaved,
  className,
}: {
  targetId: string;
  remark: string | null;
  onDone: () => void;
  onSaved?: (remark: string | null) => void;
  className?: string;
}) {
  const { run, pending } = useAction();
  const [value, setValue] = useState(remark ?? "");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // pending 要等下一次渲染才更新，连按两次 Enter 时用 ref 挡住第二次提交
  const submitting = useRef(false);
  const draft = remarkDraft(value, remark);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const save = async () => {
    if (submitting.current || draft.tooLong) return;
    if (draft.unchanged) {
      onDone();
      return;
    }
    submitting.current = true;
    setError(null);
    const r = await run(() => setContactRemarkAction({ targetId, remark: draft.clears ? null : draft.value }), {
      refresh: false,
      success: draft.clears ? "备注已清除" : "备注已保存",
      onSuccess: (res) => {
        applyRemark(res.targetId, res.remark);
        onSaved?.(res.remark);
        onDone();
      },
    });
    submitting.current = false;
    if (!r.ok) {
      setError(r.error);
      inputRef.current?.focus();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const intent = remarkKeyIntent({ key: e.key, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode });
    if (!intent) return;
    e.preventDefault();
    e.stopPropagation();
    if (intent === "save") void save();
    else if (!submitting.current) onDone();
  };

  const hint = error ?? (draft.tooLong ? `备注不能超过 ${CONTACT_REMARK_MAX} 个字` : remark && draft.clears ? "留空保存即清除备注，恢复显示原名" : "仅自己可见");

  return (
    <div className={cn("min-w-0", className)} data-testid="remark-inline-editor">
      <div className="flex items-center gap-1.5">
        <Input
          ref={inputRef}
          value={value}
          placeholder="输入备注名…"
          aria-label="备注名"
          aria-invalid={draft.tooLong || !!error || undefined}
          readOnly={pending}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={onKeyDown}
          className="h-8 min-w-0 flex-1"
          data-testid="remark-inline-input"
        />
        {/* onMouseDown 阻止默认行为：点按钮时输入框不失焦，也不会和键盘提交互相干扰 */}
        <Button
          variant="primary"
          size="sm"
          className="h-8 shrink-0"
          loading={pending}
          disabled={draft.tooLong}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void save()}
          data-testid="remark-inline-save"
        >
          保存
        </Button>
        <Button size="sm" className="h-8 shrink-0" disabled={pending} onMouseDown={(e) => e.preventDefault()} onClick={onDone} data-testid="remark-inline-cancel">
          取消
        </Button>
      </div>
      <div className="mt-1 flex items-start justify-between gap-2 text-xs">
        <span className={cn("min-w-0 break-all", error || draft.tooLong ? "text-danger" : "text-ink-3")} role={error ? "alert" : undefined} data-testid="remark-inline-hint">
          {hint}
        </span>
        <span className={cn("shrink-0 tabular-nums", draft.tooLong ? "text-danger" : "text-ink-3")} data-testid="remark-inline-count">
          {draft.count}/{CONTACT_REMARK_MAX}
        </span>
      </div>
    </div>
  );
}
