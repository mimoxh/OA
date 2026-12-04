"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { setContactRemarkAction } from "@/app/(app)/messages/actions";
import { CONTACT_REMARK_MAX } from "@/lib/im/types";
import { applyRemark } from "./store";

const charCount = (s: string) => Array.from(s.trim()).length;

/** 设置联系人备注：只对自己生效；留空保存即清除 */
export function RemarkDialog({
  open,
  onOpenChange,
  targetId,
  name,
  remark,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetId: string;
  /** 对方原名 */
  name: string;
  remark: string | null;
  /** 保存成功后（已更新 IM 本地状态）；通讯录等服务端渲染页面用它刷新 */
  onSaved?: (remark: string | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && <RemarkForm targetId={targetId} name={name} remark={remark} onDone={() => onOpenChange(false)} onSaved={onSaved} />}
    </Dialog>
  );
}

function RemarkForm({
  targetId,
  name,
  remark,
  onDone,
  onSaved,
}: {
  targetId: string;
  name: string;
  remark: string | null;
  onDone: () => void;
  onSaved?: (remark: string | null) => void;
}) {
  const { run, pending } = useAction();
  const [value, setValue] = useState(remark ?? "");
  const count = charCount(value);
  const tooLong = count > CONTACT_REMARK_MAX;

  const save = (next: string | null) =>
    run(() => setContactRemarkAction({ targetId, remark: next }), {
      refresh: false,
      success: next?.trim() ? "备注已保存" : "备注已清除",
      onSuccess: (r) => {
        applyRemark(r.targetId, r.remark);
        onSaved?.(r.remark);
        onDone();
      },
    });

  return (
    <DialogContent
      size="sm"
      title="设置备注"
      description={`备注只有你自己能看到，不会通知 ${name}。`}
      footer={
        <>
          {remark && (
            <Button variant="danger" size="md" className="mr-auto" disabled={pending} onClick={() => void save(null)}>
              清除备注
            </Button>
          )}
          <Button size="md" disabled={pending} onClick={onDone}>
            取消
          </Button>
          <Button variant="primary" size="md" loading={pending} disabled={tooLong} onClick={() => void save(value)} data-testid="remark-save">
            保存
          </Button>
        </>
      }
    >
      <form
        className="pb-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (!tooLong && !pending) void save(value);
        }}
      >
        <div className="mb-1.5 text-[13px] text-ink-2">
          原名：<span className="break-all text-ink">{name}</span>
        </div>
        <Input
          autoFocus
          value={value}
          placeholder="输入备注名，留空即清除"
          aria-label="备注名"
          aria-invalid={tooLong || undefined}
          onChange={(e) => setValue(e.target.value)}
          className="w-full"
        />
        <div className={tooLong ? "mt-1 text-right text-xs text-danger" : "mt-1 text-right text-xs text-ink-3"}>
          {count}/{CONTACT_REMARK_MAX}
        </div>
      </form>
    </DialogContent>
  );
}
