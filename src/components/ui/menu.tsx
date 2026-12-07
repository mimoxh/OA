"use client";

import { DropdownMenu as M, Popover as P } from "radix-ui";
import { Check, ChevronRight } from "lucide-react";
import { cloneElement, isValidElement, type ComponentProps, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export const Menu = M.Root;
export const MenuTrigger = M.Trigger;
export const MenuSub = M.Sub;

export function MenuContent({
  className,
  align = "start",
  sideOffset = 5,
  collisionPadding = 8,
  ...props
}: ComponentProps<typeof M.Content>) {
  return (
    <M.Portal>
      <M.Content
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "oa-pop-panel z-50 min-w-48 max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto rounded-[10px] border border-line bg-white p-1.5 text-[13.5px] shadow-pop focus:outline-none",
          className,
        )}
        {...props}
      />
    </M.Portal>
  );
}

export function MenuItem({
  className,
  icon,
  danger,
  children,
  ...props
}: ComponentProps<typeof M.Item> & { icon?: ReactNode; danger?: boolean }) {
  const iconNode = icon ? (
    <span className={cn("flex size-4 shrink-0 items-center justify-center [&>svg]:size-[15px]", danger ? "text-danger" : "text-ink-3")}>
      {icon}
    </span>
  ) : null;
  // asChild 时 M.Item 只接受单个子元素：把图标注入被 slot 的子元素内部（如 <Link>）
  const asChildEl = isValidElement<{ children?: ReactNode }>(children) ? children : null;
  const asChildKids = asChildEl ? (Array.isArray(asChildEl.props.children) ? asChildEl.props.children : [asChildEl.props.children]) : [];
  const body =
    props.asChild && asChildEl ? (
      cloneElement(asChildEl, {}, iconNode, ...asChildKids)
    ) : (
      <>
        {iconNode}
        {children}
      </>
    );
  return (
    <M.Item
      className={cn(
        "flex h-8 cursor-pointer select-none items-center gap-2 rounded-[6px] px-2 outline-none transition-colors duration-[70ms] data-[highlighted]:bg-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        danger ? "text-danger data-[highlighted]:bg-tag-red/60" : "text-ink",
        className,
      )}
      {...props}
    >
      {body}
    </M.Item>
  );
}

export function MenuSubTrigger({
  className,
  icon,
  inset,
  children,
  ...props
}: ComponentProps<typeof M.SubTrigger> & { icon?: ReactNode; inset?: boolean }) {
  return (
    <M.SubTrigger
      className={cn(
        "flex h-8 cursor-pointer select-none items-center gap-2 rounded-[6px] px-2 text-ink outline-none transition-colors duration-[70ms] data-[highlighted]:bg-hover data-[state=open]:bg-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        inset && "pl-8",
        className,
      )}
      {...props}
    >
      {icon ? <span className="flex size-4 shrink-0 items-center justify-center text-ink-3 [&>svg]:size-[15px]">{icon}</span> : null}
      {children}
      <ChevronRight className="ml-auto size-3.5 shrink-0 text-ink-4" />
    </M.SubTrigger>
  );
}

export function MenuSubContent({
  className,
  sideOffset = 5,
  collisionPadding = 8,
  ...props
}: ComponentProps<typeof M.SubContent>) {
  return (
    <M.Portal>
      <M.SubContent
        data-global-context-menu=""
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "oa-pop-panel pointer-events-auto z-[60] min-w-48 max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto rounded-[10px] border border-line bg-white p-1.5 text-[13.5px] shadow-pop focus:outline-none",
          className,
        )}
        {...props}
      />
    </M.Portal>
  );
}

export function MenuShortcut({ className, ...props }: ComponentProps<"span">) {
  return <span className={cn("ml-auto pl-4 font-mono text-[11px] tabular-nums text-ink-4", className)} {...props} />;
}

export function MenuCheckboxItem({
  className,
  children,
  checked,
  icon,
  danger,
  ...props
}: ComponentProps<typeof M.CheckboxItem> & { icon?: ReactNode; danger?: boolean }) {
  return (
    <M.CheckboxItem
      checked={checked}
      className={cn(
        "relative flex h-8 cursor-pointer select-none items-center gap-2 rounded-[6px] py-1 pl-7 pr-2 outline-none transition-colors duration-[70ms] data-[highlighted]:bg-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        danger ? "text-danger" : "text-ink",
        className,
      )}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-4 items-center justify-center">
        <M.ItemIndicator>
          <Check className="size-3.5 text-ink" />
        </M.ItemIndicator>
      </span>
      {icon ? (
        <span className={cn("flex size-4 shrink-0 items-center justify-center [&>svg]:size-[15px]", danger ? "text-danger" : "text-ink-3")}>
          {icon}
        </span>
      ) : null}
      {children}
    </M.CheckboxItem>
  );
}

export function MenuSeparator() {
  return <M.Separator className="my-1 h-px bg-line" />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <M.Label className="px-2 py-1 text-[11.5px] font-medium text-ink-3">{children}</M.Label>;
}

export const Popover = P.Root;
export const PopoverTrigger = P.Trigger;
export const PopoverClose = P.Close;
export const PopoverAnchor = P.Anchor;

export function PopoverContent({ className, align = "start", sideOffset = 5, ...props }: ComponentProps<typeof P.Content>) {
  return (
    <P.Portal>
      <P.Content
        align={align}
        sideOffset={sideOffset}
        className={cn("oa-pop-panel z-50 rounded-[10px] border border-line bg-white p-2.5 text-[13.5px] shadow-pop focus:outline-none", className)}
        {...props}
      />
    </P.Portal>
  );
}
