import { Fragment, type ReactNode } from "react";
import { TD, TH } from "@/components/ui/table";
import { isNumeric, type ColumnState } from "@/lib/lists/define";
import { cn } from "@/lib/utils";

/** 按列设置输出表头。各列表的单元格自己渲染，没有专门渲染的列用 PlainCell */
export function ListHead({ columns }: { columns: readonly ColumnState[] }) {
  return columns.map((c) => (
    <TH key={c.id} className={isNumeric(c.kind) ? "text-right" : undefined}>
      {c.name}
    </TH>
  ));
}

/** cells 按列 id 给出整个 <TD>；plain 是其余列的文字 */
export function ListCells({ columns, cells, plain }: { columns: readonly ColumnState[]; cells: Record<string, () => ReactNode>; plain: (id: string) => string }) {
  return columns.map((c) => <Fragment key={c.id}>{cells[c.id] ? cells[c.id]() : <PlainCell column={c} text={plain(c.id)} />}</Fragment>);
}

function PlainCell({ column, text }: { column: ColumnState; text: string }) {
  if (isNumeric(column.kind)) return <TD className="text-right font-mono tabular-nums">{text}</TD>;
  return (
    <TD className={cn("max-w-64 truncate", column.kind === "date" && "whitespace-nowrap font-mono")} title={text}>
      {text}
    </TD>
  );
}
