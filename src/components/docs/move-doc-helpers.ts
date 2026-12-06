export type MoveTargetSpace = {
  id: string;
  name: string;
  icon: string;
  canEdit: boolean;
};

export type MoveTargetDoc = {
  id: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  spaceId: string;
  kind: string;
};

export type MoveParentCandidate = {
  id: string;
  title: string;
  icon: string | null;
  spaceId: string;
  depth: number;
  path: string;
};

export type MoveSpaceGroup = {
  space: MoveTargetSpace;
  pages: MoveParentCandidate[];
};

/** 收集节点自身及所有后代 ID（防环安全） */
export function collectSelfAndDescendantIds(
  docId: string,
  docs: readonly Pick<MoveTargetDoc, "id" | "parentId">[],
): Set<string> {
  const childrenMap = new Map<string, string[]>();
  for (const d of docs) {
    if (!d.parentId) continue;
    const list = childrenMap.get(d.parentId);
    if (list) list.push(d.id);
    else childrenMap.set(d.parentId, [d.id]);
  }
  const excluded = new Set<string>([docId]);
  const queue: string[] = [docId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childId of childrenMap.get(cur) ?? []) {
      if (excluded.has(childId)) continue;
      excluded.add(childId);
      queue.push(childId);
    }
  }
  return excluded;
}

/**
 * 构建「移动到…」位置选择弹窗的候选空间与父页面列表：
 * - 仅保留当前用户有编辑权限（canEdit）的空间
 * - 排除待移动文档自身及其全部后代，防止形成环路
 * - 仅 kind === "page" 的文档可作为父容器（多维表格 / 白板 / 文件不能包含子页面）
 */
export function buildMoveTargetGroups(
  docId: string,
  spaces: readonly MoveTargetSpace[],
  docs: readonly MoveTargetDoc[],
  query?: string,
): MoveSpaceGroup[] {
  const editableSpaces = spaces.filter((s) => s.canEdit);
  const excluded = collectSelfAndDescendantIds(docId, docs);
  const needle = (query ?? "").trim().toLowerCase();

  const docsBySpace = new Map<string, MoveTargetDoc[]>();
  for (const d of docs) {
    const list = docsBySpace.get(d.spaceId);
    if (list) list.push(d);
    else docsBySpace.set(d.spaceId, [d]);
  }

  const groups: MoveSpaceGroup[] = [];

  for (const space of editableSpaces) {
    const spaceDocs = docsBySpace.get(space.id) ?? [];
    const spaceDocIds = new Set(spaceDocs.map((d) => d.id));
    const childrenByParent = new Map<string | null, MoveTargetDoc[]>();
    for (const d of spaceDocs) {
      const parentKey = d.parentId && spaceDocIds.has(d.parentId) ? d.parentId : null;
      const list = childrenByParent.get(parentKey);
      if (list) list.push(d);
      else childrenByParent.set(parentKey, [d]);
    }

    const candidates: MoveParentCandidate[] = [];
    const visited = new Set<string>();
    const walk = (parentId: string | null, depth: number, ancestorTitles: string[]) => {
      for (const d of childrenByParent.get(parentId) ?? []) {
        if (visited.has(d.id)) continue;
        visited.add(d.id);
        if (excluded.has(d.id)) continue;
        if (d.kind !== "page") continue;
        const title = d.title || "无标题";
        const pathParts = [...ancestorTitles, title];
        candidates.push({
          id: d.id,
          title,
          icon: d.icon,
          spaceId: space.id,
          depth,
          path: pathParts.join(" / "),
        });
        walk(d.id, depth + 1, pathParts);
      }
    };
    walk(null, 0, []);

    if (!needle) {
      groups.push({ space, pages: candidates });
    } else {
      const spaceMatches = space.name.toLowerCase().includes(needle);
      const matchedPages = spaceMatches
        ? candidates
        : candidates.filter(
            (p) => p.title.toLowerCase().includes(needle) || p.path.toLowerCase().includes(needle),
          );
      if (spaceMatches || matchedPages.length > 0) {
        groups.push({ space, pages: matchedPages });
      }
    }
  }

  return groups;
}

export function isSameMoveLocation(
  doc: Pick<MoveTargetDoc, "spaceId" | "parentId">,
  targetSpaceId: string,
  targetParentId: string | null,
): boolean {
  return doc.spaceId === targetSpaceId && (doc.parentId ?? null) === targetParentId;
}
