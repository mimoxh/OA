import Link from "next/link";
import { forwardRef, type ButtonHTMLAttributes, type ComponentProps } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

/** 三级层级：primary 一个界面一个；default / ghost 是次级与刷新；danger / danger-ghost 用于删除、撤销、停用 */
type Variant = "primary" | "default" | "ghost" | "danger" | "danger-ghost" | "subtle";
type Size = "xs" | "sm" | "md";

const variants: Record<Variant, string> = {
  primary: "oa-btn-frosted",
  default: "oa-btn-keycap",
  ghost: "oa-btn-ghost",
  subtle: "bg-sunken text-ink hover:bg-active active:scale-[0.97] transition-[background-color,transform] duration-instant",
  danger: "oa-btn-keycap oa-btn-danger",
  "danger-ghost": "oa-btn-ghost oa-btn-danger",
};

const sizes: Record<Size, string> = {
  xs: "h-6.5 px-2 text-xs gap-1 rounded-[6px]",
  sm: "h-8 md:h-[33px] px-3 text-[13px] md:text-[13.5px] gap-1.5 rounded-[7px]",
  md: "h-9 px-3.5 text-[14px] md:text-[14.5px] gap-1.5 rounded-[8px]",
};

export function buttonClass(variant: Variant = "default", size: Size = "sm", className?: string) {
  return cn(
    "inline-flex shrink-0 items-center justify-center whitespace-nowrap font-medium select-none",
    "disabled:pointer-events-none disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink/35",
    variants[variant],
    sizes[size],
    className,
  );
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", size = "sm", loading, className, children, disabled, type = "button", ...props },
  ref,
) {
  return (
    <button ref={ref} type={type} disabled={disabled || loading} className={buttonClass(variant, size, className)} {...props}>
      {loading && <Loader2 className="size-3.5 animate-spin" />}
      {children}
    </button>
  );
});

export function LinkButton({
  variant = "default",
  size = "sm",
  className,
  ...props
}: ComponentProps<typeof Link> & { variant?: Variant; size?: Size }) {
  return <Link className={buttonClass(variant, size, className)} {...props} />;
}

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { size?: "sm" | "md" }>(
  function IconButton({ className, size = "sm", type = "button", ...props }, ref) {
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "oa-btn-ghost inline-flex items-center justify-center rounded-[7px] text-ink-3 disabled:opacity-40",
          size === "sm" ? "size-7" : "size-8",
          className,
        )}
        {...props}
      />
    );
  },
);
