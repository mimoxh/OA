import type { ReactNode } from "react";
import { formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { PrintPortal } from "./print-portal";

/**
 * A4 打印件，屏幕上不显示；一个页面只放一份，用 PrintButton 打印。
 * 页面传进来的内容都会下发到浏览器，受权限限制的字段要在服务端去掉，不能只在这里不显示。
 * 纸面宽约 688px，响应式断点类名不生效，不要用。
 */
export function PrintSheet({
  company,
  title,
  subtitle,
  no,
  children,
}: {
  /** getCompanyName(db) 的结果；没有设置时不留这一行 */
  company: string | null;
  title: string;
  subtitle?: ReactNode;
  no: string;
  children: ReactNode;
}) {
  return (
    <PrintPortal>
      {company && (
        <div data-print-company className="mb-3 text-center text-[15px] font-semibold [overflow-wrap:anywhere]">
          {company}
        </div>
      )}
      <div className="flex items-end justify-between gap-6 border-b-2 border-black pb-2">
        <div className="min-w-0">
          <div className="text-xl font-bold">{title}</div>
          {subtitle && <div className="mt-1 [overflow-wrap:anywhere]">{subtitle}</div>}
        </div>
        <div className="shrink-0 text-right">
          <div className="font-mono text-base font-semibold">{no}</div>
          <div>
            打印时间：<span className="font-mono">{formatDateTime(new Date())}</span>
          </div>
        </div>
      </div>
      {children}
    </PrintPortal>
  );
}

export type PrintField = { label: string; value: ReactNode; /** 编号与日期 */ mono?: boolean; /** 独占一行 */ wide?: boolean };

export function PrintFields({ items }: { items: PrintField[] }) {
  return (
    <div className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1">
      {items.map((f, i) => (
        <div key={i} className={cn("min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]", f.wide && "col-span-2")}>
          {f.label}：<span className={cn(f.mono && "font-mono")}>{f.value ?? "—"}</span>
        </div>
      ))}
    </div>
  );
}

export type PrintColumn = { name: string; /** 右对齐 */ numeric?: boolean; mono?: boolean; /** 固定宽度的类名 */ width?: string };

/** 跨页时每页重复表头，一行不会被分到两页 */
export function PrintTable({ columns, rows }: { columns: PrintColumn[]; rows: ReactNode[][] }) {
  return (
    <table className="mt-3 w-full border-collapse">
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.name} className={cn("whitespace-nowrap border border-black px-1.5 py-1 font-semibold", c.numeric ? "text-right" : "text-left", c.width)}>
              {c.name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {columns.map((c, j) => (
              <td
                key={c.name}
                className={cn("border border-black px-1.5 py-1", c.numeric ? "whitespace-nowrap text-right" : "whitespace-pre-wrap [overflow-wrap:anywhere]", (c.numeric || c.mono) && "font-mono")}
              >
                {row[j]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function PrintTotal({ value }: { value: string }) {
  return (
    <div data-print-keep className="mt-2 text-right text-[13px] font-semibold">
      合计：<span className="font-mono">{value}</span>
    </div>
  );
}

export function PrintNote({ children }: { children: ReactNode }) {
  return (
    <div data-print-keep className="mt-2">
      {children}
    </div>
  );
}

export function PrintSignatures({ names }: { names: string[] }) {
  return (
    <div data-print-keep className="mt-6 grid grid-cols-3 gap-x-4 gap-y-5">
      {names.map((n, i) => (
        <div key={i} className="[overflow-wrap:anywhere]">
          {n}：________________
        </div>
      ))}
    </div>
  );
}
