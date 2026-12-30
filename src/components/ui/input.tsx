import { forwardRef, useId, type InputHTMLAttributes, type ReactElement, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";

const base =
  "oa-input w-full rounded-[7px] border border-line-strong bg-canvas px-2.5 text-[14px] text-ink placeholder:text-ink-4 transition-[border-color,box-shadow] duration-fast " +
  "focus:border-ink focus:outline-none focus:ring-[3px] focus:ring-ink/8 disabled:bg-sunken disabled:text-ink-3";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...props }, ref) {
  return <input ref={ref} className={cn(base, "h-[34px] max-md:h-9", className)} {...props} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, rows = 3, ...props },
  ref,
) {
  return <textarea ref={ref} rows={rows} className={cn(base, "py-2 leading-relaxed", className)} {...props} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...props },
  ref,
) {
  return (
    <select
      ref={ref}
      className={cn(base, "h-[34px] max-md:h-9 appearance-none bg-[length:15px] bg-[right_8px_center] bg-no-repeat pr-8", className)}
      style={{
        backgroundImage:
          "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")",
      }}
      {...props}
    >
      {children}
    </select>
  );
});

export function Label({ children, required, className }: { children: ReactNode; required?: boolean; className?: string }) {
  return (
    <span className={cn("mb-1.5 block text-[12.5px] font-medium text-ink-2", className)}>
      {children}
      {required && <span className="ml-0.5 text-danger">*</span>}
    </span>
  );
}

/** 表单字段：标签 + 控件 + 提示 */
export function Field({
  label,
  required,
  hint,
  className,
  children,
}: {
  label: ReactNode;
  required?: boolean;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={cn("block", className)}>
      <Label required={required}>{label}</Label>
      {children}
      {hint && <span className="mt-1 block text-xs text-ink-3">{hint}</span>}
    </label>
  );
}

/** 控件和操作按钮同一行：垂直居中，按钮与 Input / Select 同高、同圆角 */
export const controlRowClass =
  "flex items-center gap-2 [&>button]:h-[34px] [&>button]:rounded-[7px] max-md:[&>button]:h-9";

/** 带右侧操作的表单字段：标签在上，控件与按钮同一行，提示在整行下方。children 是一个能接收 id 的控件（Input / Select） */
export function ActionField({
  label,
  required,
  hint,
  action,
  className,
  children,
}: {
  label: ReactNode;
  required?: boolean;
  hint?: ReactNode;
  action: ReactNode;
  className?: string;
  children: ReactElement;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className={className}>
      <label htmlFor={id} className="block w-fit">
        <Label required={required}>{label}</Label>
      </label>
      <div className={controlRowClass}>
        <Slot.Root id={id} aria-describedby={hintId} className="min-w-0 flex-1">
          {children}
        </Slot.Root>
        {action}
      </div>
      {hint && (
        <span id={hintId} className="mt-1 block text-xs text-ink-3">
          {hint}
        </span>
      )}
    </div>
  );
}

export function Checkbox({ label, className, ...props }: InputHTMLAttributes<HTMLInputElement> & { label?: ReactNode }) {
  return (
    <label className={cn("inline-flex items-center gap-2 text-[14px] text-ink", className)}>
      <input type="checkbox" className="size-4 rounded border-line-strong accent-brand" {...props} />
      {label}
    </label>
  );
}
