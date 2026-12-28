import { INDEX_LETTERS } from "./pinyin";

/** 通讯录按部门筛选：只列出该部门的直属成员（与部门旁的人数一致），下级部门作为可继续点选的入口 */
export function contactsDeptScope<T extends { id: string; parentId: string | null }>(depts: T[], deptId: string): { memberDeptIds: string[]; children: T[] } | null {
  if (!deptId || !depts.some((d) => d.id === deptId)) return null;
  return { memberDeptIds: [deptId], children: depts.filter((d) => d.parentId === deptId && d.id !== deptId) };
}

/** 树形部门列表里每个部门的完整名称：「研发中心 / 前端组」 */
export function departmentPaths(flat: readonly { id: string; name: string; parentId: string | null }[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const d of flat) {
    const parent = d.parentId ? paths.get(d.parentId) : undefined;
    paths.set(d.id, parent ? `${parent} / ${d.name}` : d.name);
  }
  return paths;
}

export type ContactGrouping = "dept" | "letter";

type Groupable = {
  /** 姓名（或备注）首字母；机器人没有，始终按自己的组显示 */
  letter: string | null;
  groupKey: string;
  /** 组名：部门完整名称、「未分配部门」或机器人类别 */
  group: string;
  /** 组的先后（部门树顺序）；不传按出现顺序 */
  groupOrder?: number;
};

export type ContactGroup<T> = { key: string; title: string; rows: T[] };

/** 通讯录列表分组；同组内保持传入顺序（服务端已按拼音排好） */
export function groupContacts<T extends Groupable>(rows: readonly T[], by: ContactGrouping): ContactGroup<T>[] {
  const groups = new Map<string, ContactGroup<T> & { order: number }>();
  for (const row of rows) {
    const letter = by === "letter" ? row.letter : null;
    const key = letter ? `letter-${letter}` : row.groupKey;
    let group = groups.get(key);
    if (!group) {
      // 字母组排在机器人前面
      const order = letter ? INDEX_LETTERS.indexOf(letter as (typeof INDEX_LETTERS)[number]) - INDEX_LETTERS.length : (row.groupOrder ?? 0);
      groups.set(key, (group = { key, title: letter ?? row.group, rows: [], order }));
    }
    group.rows.push(row);
  }
  return [...groups.values()].sort((a, b) => a.order - b.order).map(({ key, title, rows: members }) => ({ key, title, rows: members }));
}
