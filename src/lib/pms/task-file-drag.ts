/** 从资源管理器 / 访达拖文件进来的判断。拖拽途中浏览器只给类型和数量，松手后才读得到文件 */

/** 拖的是文件，不是选中的文字、链接或看板卡片 */
export const hasDraggedFiles = (data: { types?: ArrayLike<string> } | null | undefined): boolean => Array.from(data?.types ?? []).includes("Files");

/** 正拖着几个文件；浏览器不给时为 null */
export function draggedFileCount(data: { items?: ArrayLike<{ kind: string }> } | null | undefined): number | null {
  return Array.from(data?.items ?? []).filter((item) => item.kind === "file").length || null;
}
