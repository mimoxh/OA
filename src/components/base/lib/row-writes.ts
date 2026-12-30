/**
 * 行写入队列：多值单元格（协作人、多选）改了就立刻显示，不等接口返回。
 * 同一行的写入按点击顺序逐个发出：连续点掉两个芯片时，后一次以前一次的结果为准，先回来的响应也不会把已移除的芯片带回来。
 */
import type { FieldDefinition, RowDTO, RowPatch } from "@/lib/base/core/types";
import type { PropertyValue } from "@/lib/docs/database/types";
import { isMultiPersonField } from "./field-rules";

/** 可以先显示后确认的字段：值只影响这个单元格自己，不牵动状态流转与分组计数 */
export function isInstantField(field: FieldDefinition): boolean {
  return field.type === "multi_select" || isMultiPersonField(field);
}

type Properties = Record<string, PropertyValue | null>;

function overlay(row: RowDTO, patches: readonly Properties[]): RowDTO {
  if (!patches.length) return row;
  const properties = { ...row.properties };
  for (const patch of patches) {
    for (const [id, value] of Object.entries(patch)) {
      if (value === null) delete properties[id];
      else properties[id] = value;
    }
  }
  return { ...row, properties };
}

type Pending = { confirmed: RowDTO | undefined; patches: Properties[]; tail: Promise<unknown>; count: number };

export class RowWriteQueue {
  private readonly rows = new Map<string, Pending>();

  /** 服务端给的行 + 还没确认的本地改动；回读（实时刷新）经过这里才不会盖掉正在提交的改动 */
  reconcile(row: RowDTO): RowDTO {
    const p = this.rows.get(row.id);
    if (!p) return row;
    p.confirmed = row;
    return overlay(row, p.patches);
  }

  /**
   * 排队写一行。instant 里的字段立即经 show 显示；write 成功后显示服务端的行，失败则退回最近一次确认的行并把错误抛给调用方。
   */
  async write<R extends RowDTO>(
    rowId: string,
    patch: RowPatch,
    opts: { current: RowDTO | undefined; fields: readonly FieldDefinition[]; write: () => Promise<R>; show: (row: RowDTO) => void },
  ): Promise<R> {
    const entry: Pending = this.rows.get(rowId) ?? { confirmed: opts.current, patches: [], tail: Promise.resolve(), count: 0 };
    this.rows.set(rowId, entry);
    const instant = new Set(opts.fields.filter(isInstantField).map((f) => f.id));
    const local = Object.fromEntries(Object.entries(patch.properties ?? {}).filter(([id]) => instant.has(id))) as Properties;
    const hasLocal = Object.keys(local).length > 0;
    if (hasLocal) {
      entry.patches.push(local);
      if (entry.confirmed) opts.show(overlay(entry.confirmed, entry.patches));
    }
    entry.count += 1;
    const settle = () => {
      if (hasLocal) entry.patches.splice(entry.patches.indexOf(local), 1);
      entry.count -= 1;
      if (entry.count === 0) this.rows.delete(rowId);
    };
    const result = entry.tail.then(opts.write);
    entry.tail = result.catch(() => {});
    try {
      const updated = await result;
      settle();
      entry.confirmed = updated;
      opts.show(overlay(updated, entry.patches));
      return updated;
    } catch (e) {
      settle();
      if (hasLocal && entry.confirmed) opts.show(overlay(entry.confirmed, entry.patches));
      throw e;
    }
  }
}
