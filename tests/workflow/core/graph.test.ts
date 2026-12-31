// PRJ001-31 A2：图分析。并行汇聚后各分支都已执行，条件汇聚后只执行了其中一支
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeGraph } from "@/lib/workflow/core/graph";

/** 以 c 开头的节点是条件节点，出口 y / n */
const g = (edges: string, entries = ["s"]) => {
  const list = edges.split(" ").map((e) => {
    const [from, target] = e.split(">");
    const [source, handle] = from.split(":");
    return { source, target, handle: handle ?? null };
  });
  return analyzeGraph({ nodeIds: [...new Set(list.flatMap((e) => [e.source, e.target]))], edges: list, entries, handlesOf: (id) => (id.startsWith("c") ? ["y", "n"] : null) });
};

describe("必然已执行", () => {
  const cases: [string, string, string, string, boolean][] = [
    ["串行", "s>a a>b", "a", "b", true],
    ["并行汇聚", "s>a s>b a>t b>t", "a", "t", true],
    ["条件汇聚", "s>c c:y>a c:n>b a>t b>t", "a", "t", false],
    ["条件节点自身", "s>c c:y>a c:n>b a>t b>t", "c", "t", true],
    ["条件的同一支内", "s>c c:y>a a>b c:n>t b>t", "a", "b", true],
    ["同一支内再并行汇聚", "s>c c:y>a c:y>b a>t b>t c:n>x", "a", "t", true],
    ["一条并行支里的 if/else 先汇合再与另一支汇聚", "s>c s>p c:y>a c:n>b a>m b>m m>t p>t", "m", "t", true],
    ["同上，但 if/else 的单支不必然执行", "s>c s>p c:y>a c:n>b a>m b>m m>t p>t", "a", "t", false],
    ["并行支里只接了一个出口", "s>c s>p c:y>a a>t p>t", "a", "t", false],
    ["嵌套条件：两层都汇合", "s>c c:y>c2 c2:y>a c2:n>b a>m b>m c:n>m m>t", "c2", "t", false],
    ["条件一支直连、一支经过节点", "s>c c:y>a a>t c:n>t", "a", "t", false],
  ];
  for (const [name, edges, source, target, want] of cases) it(name, () => assert.equal(g(edges).alwaysRunsBefore(source, target), want));

  it("多个入口（循环体）都会执行", () => {
    assert.equal(g("a>x b>y x>t y>t", ["a", "b"]).alwaysRunsBefore("x", "t"), true);
    const end = g("a>c c:y>x c:n>y", ["a"]);
    assert.deepEqual([end.alwaysRuns("c"), end.alwaysRuns("x")], [true, false]);
  });

  it("非上游不算，哪怕它必然执行", () => {
    const r = g("s>a s>b");
    assert.equal(r.alwaysRunsBefore("b", "a"), false);
    assert.equal(r.isUpstream("b", "a"), false);
  });
});

it("随机图对照：枚举全部分支走法，凡判为必然执行的都成立，漏判极少", () => {
  let seed = 7;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let claimed = 0;
  let missed = 0;
  for (let round = 0; round < 400; round++) {
    const conditions = rand(4);
    const ids = ["s", ...Array.from({ length: 8 }, (_, i) => (i < conditions ? `c${i}` : `n${i}`)).sort(() => rand(3) - 1)];
    const isCond = (id: string) => id.startsWith("c");
    const edges = ids.slice(1).flatMap((target, i) =>
      Array.from({ length: 1 + rand(2) }, () => {
        const source = ids[rand(i + 1)];
        return { source, target, handle: isCond(source) ? ["y", "n"][rand(2)] : null };
      }),
    );
    const r = analyzeGraph({ nodeIds: ids, edges, entries: ["s"], handlesOf: (id) => (isCond(id) ? ["y", "n"] : null) });
    const conds = ids.filter(isCond);
    const runs = Array.from({ length: 2 ** conds.length }, (_, bits) => {
      const ran = new Set(["s"]);
      for (const id of ids) if (edges.some((e) => e.target === id && ran.has(e.source) && (e.handle === null || e.handle === ((bits >> conds.indexOf(e.source)) & 1 ? "y" : "n")))) ran.add(id);
      return ran;
    });
    for (const target of ids) {
      for (const source of ids) {
        if (!r.isUpstream(source, target)) continue;
        const truth = runs.every((ran) => !ran.has(target) || ran.has(source));
        const claim = r.alwaysRunsBefore(source, target);
        if (claim) assert.ok(truth, JSON.stringify({ source, target, edges }));
        if (claim) claimed++;
        else if (truth) missed++;
      }
    }
  }
  assert.ok(claimed > 1000);
  // 漏判只会多要求一次 default()，允许少量
  assert.ok(missed / (claimed + missed) < 0.02, `漏判 ${missed} / ${claimed + missed}`);
});

it("随机图对照（含允许分支失败的汇聚）：枚举全部分支走法与失败组合，凡判为必然执行的都成功", () => {
  let seed = 11;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let claimed = 0;
  let missed = 0;
  let failures = 0;
  for (let round = 0; round < 300; round++) {
    const conditions = rand(3);
    const ids = ["s", ...Array.from({ length: 6 }, (_, i) => (i < conditions ? `c${i}` : `n${i}`)).sort(() => rand(3) - 1)];
    const isCond = (id: string) => id.startsWith("c");
    const edges = ids.slice(1).flatMap((target, i) =>
      Array.from({ length: 1 + rand(2) }, () => {
        const source = ids[rand(i + 1)];
        return { source, target, handle: isCond(source) ? ["y", "n"][rand(2)] : null };
      }),
    );
    const joins = new Set(ids.filter((id) => edges.filter((e) => e.target === id).length > 1 && rand(2)));
    const r = analyzeGraph({ nodeIds: ids, edges, entries: ["s"], handlesOf: (id) => (isCond(id) ? ["y", "n"] : null), continuesOnFailure: (id) => joins.has(id) });
    const conds = ids.filter(isCond);
    const failable = ids.filter((id) => r.mayFail(id));
    failures += failable.length;
    // 每种走法：成功的节点集合，以及运行是否因全部分支失败而终止
    const runs: { ok: Set<string>; finished: boolean }[] = [];
    for (let bits = 0; bits < 2 ** (conds.length + failable.length); bits++) {
      const ok = new Set<string>();
      const failed = new Set<string>();
      let finished = true;
      for (const id of ids) {
        const ins = edges.filter((e) => e.target === id);
        const taken = id === "s" || ins.some((e) => ok.has(e.source) && (e.handle === null || e.handle === ((bits >> conds.indexOf(e.source)) & 1 ? "y" : "n")));
        const broken = ins.some((e) => failed.has(e.source));
        if (broken && !joins.has(id)) failed.add(id);
        else if (broken && !taken) {
          finished = false;
          break;
        } else if (taken) (failable.includes(id) && (bits >> (conds.length + failable.indexOf(id))) & 1 ? failed : ok).add(id);
      }
      runs.push({ ok, finished });
    }
    for (const target of ids) {
      assert.ok(!r.alwaysRuns(target) || runs.every((x) => !x.finished || x.ok.has(target)), JSON.stringify({ target, edges, joins: [...joins] }));
      for (const source of ids) {
        if (!r.isUpstream(source, target)) continue;
        const truth = runs.every((x) => !x.ok.has(target) || x.ok.has(source));
        const claim = r.alwaysRunsBefore(source, target);
        if (claim) assert.ok(truth, JSON.stringify({ source, target, edges, joins: [...joins] }));
        if (claim) claimed++;
        else if (truth) missed++;
      }
    }
  }
  assert.ok(claimed > 1000 && failures > 100);
  assert.ok(missed / (claimed + missed) < 0.05, `漏判 ${missed} / ${claimed + missed}`);
});

describe("拓扑与环", () => {
  it("无环给出拓扑序", () => {
    const { order, cycle } = g("s>a s>b a>t b>t");
    assert.equal(cycle, null);
    assert.deepEqual([order![0], order!.at(-1)], ["s", "t"]);
  });
  it("有环时只列出环上的节点，不含下游", () => {
    const r = g("s>a a>b b>a b>t");
    assert.equal(r.order, null);
    assert.deepEqual([...r.cycle!].sort(), ["a", "b"]);
    assert.equal(r.isUpstream("s", "t"), true);
  });
  it("可达集合", () => {
    const r = g("s>a x>y y>a");
    assert.deepEqual([...r.reachableFrom(["s"])].sort(), ["a", "s"]);
    assert.deepEqual([...r.canReach(["y"])].sort(), ["x", "y"]);
  });
  it("6000 个节点的长链（草稿期不限节点数）可以分析，不爆栈", () => {
    const n = 6000;
    const r = analyzeGraph({ nodeIds: Array.from({ length: n }, (_, i) => `n${i}`), edges: Array.from({ length: n - 1 }, (_, i) => ({ source: `n${i}`, target: `n${i + 1}`, handle: null })), entries: ["n0"], handlesOf: () => null });
    assert.equal(r.alwaysRunsBefore("n0", `n${n - 1}`), true);
  });
});
