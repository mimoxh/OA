/** 跨机同名分支 head 对比（纯函数）。 */

export type BranchCompareSetup = {
  branches: { name: string; head: string }[];
  currentBranch?: string | null;
  recentCommitShas: string[];
};

export type BranchComparison = {
  branch: string;
  headA: string;
  headB: string;
  relation: "in_sync" | "a_ahead" | "a_behind" | "diverged" | "unknown";
  count: number | null;
};

export function compareSetupBranches(a: BranchCompareSetup, b: BranchCompareSetup): BranchComparison[] {
  const bByName = new Map(b.branches.map((x) => [x.name, x.head]));
  return a.branches
    .filter((x) => bByName.has(x.name))
    .map((x) => {
      const headB = bByName.get(x.name)!;
      let relation: BranchComparison["relation"] = "unknown";
      let count: number | null = null;
      if (x.head === headB) relation = "in_sync";
      else {
        const behindIndex = b.recentCommitShas.indexOf(x.head);
        const aheadIndex = a.recentCommitShas.indexOf(headB);
        if (behindIndex >= 0) {
          relation = "a_behind";
          count = x.name === b.currentBranch ? behindIndex : null;
        } else if (aheadIndex >= 0) {
          relation = "a_ahead";
          count = x.name === a.currentBranch ? aheadIndex : null;
        } else if (a.recentCommitShas.some((sha) => b.recentCommitShas.includes(sha))) {
          relation = "diverged";
        }
      }
      return { branch: x.name, headA: x.head, headB, relation, count };
    })
    .sort((x, y) => x.branch.localeCompare(y.branch));
}
