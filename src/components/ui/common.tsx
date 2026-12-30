"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search } from "lucide-react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger, type DialogControl } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** 列表页搜索框：同步到 URL 查询参数（默认 q），防抖 300ms */
export function SearchInput({ placeholder = "搜索…", param = "q", className }: { placeholder?: string; param?: string; className?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [value, setValue] = useState(params.get(param) ?? "");
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const t = setTimeout(() => {
      const next = new URLSearchParams(params.toString());
      if (value) next.set(param, value);
      else next.delete(param);
      next.delete("page");
      router.replace(`${pathname}${next.toString() ? `?${next}` : ""}`);
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return (
    <label className={cn("relative block w-60", className)}>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-4" />
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        className="h-[33px] w-full rounded-[7px] border border-line-strong bg-canvas pl-8 pr-2.5 text-[13.5px] text-ink placeholder:text-ink-4 transition-[border-color,box-shadow] duration-fast focus:border-ink focus:outline-none focus:ring-[3px] focus:ring-ink/8 max-md:h-8"
      />
    </label>
  );
}

type ConfirmOptions = {
  title?: ReactNode;
  description?: ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => Promise<unknown> | unknown;
};

/** 二次确认对话框，从菜单项打开时用；按钮用 ConfirmButton */
export function ConfirmDialog({
  trigger,
  open,
  onOpenChange,
  onCloseAutoFocus,
  title = "确认操作",
  description,
  confirmText = "确认",
  danger,
  onConfirm,
}: ConfirmOptions & DialogControl & { trigger?: ReactNode }) {
  const [loading, setLoading] = useState(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        size="sm"
        title={title}
        description={description}
        onCloseAutoFocus={onCloseAutoFocus}
        footer={
          <>
            <Button onClick={() => onOpenChange(false)}>取消</Button>
            <Button
              variant={danger ? "danger" : "primary"}
              loading={loading}
              onClick={async () => {
                setLoading(true);
                try {
                  await onConfirm();
                  onOpenChange(false);
                } finally {
                  setLoading(false);
                }
              }}
            >
              {confirmText}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}

/** danger 的确认按钮，打开它的按钮也用危险色 */
const DANGER_TRIGGER: Partial<Record<NonNullable<ButtonProps["variant"]>, ButtonProps["variant"]>> = { default: "danger", ghost: "danger-ghost" };

/** 二次确认按钮 */
export function ConfirmButton({ title, description, confirmText, danger, onConfirm, variant = "default", ...buttonProps }: Omit<ButtonProps, "onClick" | "title"> & ConfirmOptions) {
  const [open, setOpen] = useState(false);
  const trigger = <Button variant={(danger && DANGER_TRIGGER[variant]) || variant} {...buttonProps} />;
  return <ConfirmDialog {...{ title, description, confirmText, danger, onConfirm, open }} onOpenChange={setOpen} trigger={trigger} />;
}

/** 筛选标签的外观：文字加等宽的数量 */
export const filterPillClass = (active: boolean) =>
  cn(
    "flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium transition-[background-color,color,transform] duration-instant active:scale-[0.97]",
    active ? "oa-obsidian-badge !font-sans" : "text-ink-2 hover:bg-hover hover:text-ink",
  );

export function FilterPillLabel({ label, count, active }: { label: ReactNode; count?: number; active: boolean }) {
  return (
    <>
      <span>{label}</span>
      {count !== undefined && <span className={cn("font-mono text-[11px] tabular-nums", active ? "text-ink-2" : "text-ink-4")}>{count}</span>}
    </>
  );
}

/** 链接式筛选标签：?status=xxx */
export function FilterPills({
  param = "status",
  options,
}: {
  param?: string;
  options: { value: string; label: ReactNode; count?: number }[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const current = params.get(param) ?? "";
  return (
    <div className="flex flex-wrap items-center gap-1">
      {[{ value: "", label: "全部" } as { value: string; label: ReactNode; count?: number }, ...options].map((o) => {
        const active = current === o.value;
        return (
          <button
            key={o.value}
            type="button"
            onClick={() => {
              const next = new URLSearchParams(params.toString());
              if (o.value) next.set(param, o.value);
              else next.delete(param);
              next.delete("page");
              router.replace(`${pathname}${next.toString() ? `?${next}` : ""}`);
            }}
            className={filterPillClass(active)}
          >
            <FilterPillLabel label={o.label} count={o.count} active={active} />
          </button>
        );
      })}
    </div>
  );
}
