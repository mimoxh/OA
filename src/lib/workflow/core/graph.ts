/**
 * 同一层节点（顶层，或某个循环的循环体）的图分析。
 *
 * 运行规则：节点等所有入边有结果后，只要有一条走通就执行；条件节点只走通一个出口，其他节点走通全部出边。
 * 因此并行汇聚后每条分支都已执行，条件汇聚后只执行了其中一支。普通支配关系分不出这两者（并行分支都不支配汇聚点），
 * 这里改为计算「某节点执行时，哪些节点必然也执行」。
 */
export type GraphEdge = { source: string; target: string; handle: string | null };

export type GraphInput = {
  nodeIds: readonly string[];
  /** 两端都在 nodeIds 里 */
  edges: readonly GraphEdge[];
  /** 一定会执行的入口：顶层为开始节点，循环体为所有没有入边的节点 */
  entries: readonly string[];
  /** 条件节点的全部出口，其他节点为 null */
  handlesOf: (id: string) => readonly string[] | null;
};

export type GraphAnalysis = {
  /** 拓扑序；有环为 null */
  order: string[] | null;
  /** 其中一个环上的节点，按连线方向；无环为 null */
  cycle: string[] | null;
  /** target 执行前，source 已有结果（执行过或被跳过） */
  isUpstream(source: string, target: string): boolean;
  /** source 在 target 上游，且只要 target 执行，source 就一定执行过。有环时退化为 isUpstream */
  alwaysRunsBefore(source: string, target: string): boolean;
  /** 从入口出发必然执行。有环时恒为 true */
  alwaysRuns(id: string): boolean;
  /** 从 ids 沿连线能走到的节点，含自身 */
  reachableFrom(ids: readonly string[]): Set<string>;
  /** 能走到 ids 的节点，含自身 */
  canReach(ids: readonly string[]): Set<string>;
};

// 节点集合用 BigInt 位图表示：草稿不限节点数，用 Set 存每个节点的集合会占用平方级内存
const NONE = BigInt(0);
const ONE = BigInt(1);

export function analyzeGraph({ nodeIds, edges, entries, handlesOf }: GraphInput): GraphAnalysis {
  const incoming = new Map<string, GraphEdge[]>(nodeIds.map((id) => [id, []]));
  const outgoing = new Map<string, GraphEdge[]>(nodeIds.map((id) => [id, []]));
  for (const e of edges) {
    incoming.get(e.target)!.push(e);
    outgoing.get(e.source)!.push(e);
  }

  const walk = (from: readonly string[], next: (id: string) => string[]) => {
    const seen = new Set(from);
    for (const id of seen) for (const n of next(id)) seen.add(n);
    return seen;
  };
  const reachableFrom = (ids: readonly string[]) => walk(ids, (id) => outgoing.get(id)!.map((e) => e.target));
  const canReach = (ids: readonly string[]) => walk(ids, (id) => incoming.get(id)!.map((e) => e.source));

  const pending = new Map(nodeIds.map((id) => [id, incoming.get(id)!.length]));
  const order = nodeIds.filter((id) => pending.get(id) === 0);
  for (const id of order) {
    for (const { target } of outgoing.get(id)!) {
      const left = pending.get(target)! - 1;
      pending.set(target, left);
      if (left === 0) order.push(target);
    }
  }

  if (order.length < nodeIds.length) {
    // 剩下的节点都至少有一个剩下的上游，沿上游一直走必然走回环上
    const done = new Set(order);
    const path: string[] = [];
    let at = nodeIds.find((id) => !done.has(id))!;
    while (!path.includes(at)) {
      path.push(at);
      at = incoming.get(at)!.find((e) => !done.has(e.source))!.source;
    }
    let last: { target: string; upstream: Set<string> } | null = null;
    const isUpstream = (source: string, target: string) => {
      if (last?.target !== target) last = { target, upstream: walk(incoming.get(target)!.map((e) => e.source), (id) => incoming.get(id)!.map((e) => e.source)) };
      return last.upstream.has(source);
    };
    return { order: null, cycle: path.slice(path.indexOf(at)).reverse(), isUpstream, alwaysRunsBefore: isUpstream, alwaysRuns: () => true, reachableFrom, canReach };
  }

  const bit = new Map(nodeIds.map((id, i) => [id, ONE << BigInt(i)]));
  const has = (set: bigint, id: string) => (set & (bit.get(id) ?? NONE)) !== NONE;
  const union = (sets: Iterable<bigint>) => [...sets].reduce((a, b) => a | b, NONE);
  const intersect = (sets: readonly bigint[]) => (sets.length ? sets.reduce((a, b) => a & b) : NONE);

  // implied(n)：n 执行后必然执行的节点（含自身）。条件节点取各出口的交集，没接线的出口什么都不带来
  const implied = new Map<string, bigint>();
  const viaHandle = (id: string, handle: string | null) => union(outgoing.get(id)!.filter((e) => e.handle === handle).map((e) => implied.get(e.target)!));
  for (const id of [...order].reverse()) {
    const handles = handlesOf(id);
    const next = handles ? intersect(handles.map((h) => viaHandle(id, h))) : union(outgoing.get(id)!.map((e) => implied.get(e.target)!));
    implied.set(id, bit.get(id)! | next);
  }

  // certain(n)：n 执行时必然也执行的节点。至少有一条入边走通，所以对各入边的结论取交集
  const always = union(entries.map((id) => implied.get(id)!));
  const upstream = new Map<string, bigint>();
  const certain = new Map<string, bigint>();
  for (const id of order) {
    const ins = incoming.get(id)!;
    upstream.set(id, union(ins.map((e) => bit.get(e.source)! | upstream.get(e.source)!)));
    certain.set(id, always | implied.get(id)! | intersect(ins.map((e) => certain.get(e.source)! | (e.handle === null ? NONE : viaHandle(e.source, e.handle)))));
  }

  const isUpstream = (source: string, target: string) => has(upstream.get(target)!, source);
  return {
    order,
    cycle: null,
    isUpstream,
    alwaysRunsBefore: (source, target) => isUpstream(source, target) && has(certain.get(target)!, source),
    alwaysRuns: (id) => has(always, id),
    reachableFrom,
    canReach,
  };
}
