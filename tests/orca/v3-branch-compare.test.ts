import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareSetupBranches } from "@/lib/orca/v3/branch-compare";

describe("v3 compareSetupBranches", () => {
  it("in_sync / a_behind / a_ahead / diverged / unknown，并只在 currentBranch 上给出 count", () => {
    const out = compareSetupBranches(
      {
        branches: [
          { name: "main", head: "h2" },
          { name: "feature", head: "f2" },
          { name: "diverge", head: "d2" },
          { name: "same", head: "s" },
        ],
        currentBranch: "main",
        recentCommitShas: ["h2", "h1", "base"],
      },
      {
        branches: [
          { name: "main", head: "h1" },
          { name: "feature", head: "f3" },
          { name: "diverge", head: "d3" },
          { name: "same", head: "s" },
        ],
        currentBranch: "feature",
        recentCommitShas: ["f3", "f2", "d1", "base"],
      },
    );
    assert.deepEqual(out, [
      { branch: "diverge", headA: "d2", headB: "d3", relation: "diverged", count: null },
      { branch: "feature", headA: "f2", headB: "f3", relation: "a_behind", count: 1 },
      { branch: "main", headA: "h2", headB: "h1", relation: "a_ahead", count: 1 },
      { branch: "same", headA: "s", headB: "s", relation: "in_sync", count: null },
    ]);

    const unknown = compareSetupBranches(
      { branches: [{ name: "dev", head: "u2" }], recentCommitShas: ["u2"] },
      { branches: [{ name: "dev", head: "u3" }], recentCommitShas: ["u3"] },
    );
    assert.deepEqual(unknown, [{ branch: "dev", headA: "u2", headB: "u3", relation: "unknown", count: null }]);
  });

  it("非当前分支不计 count；没有共同分支返回空数组", () => {
    const out = compareSetupBranches(
      { branches: [{ name: "dev", head: "a" }], currentBranch: "main", recentCommitShas: ["a"] },
      { branches: [{ name: "dev", head: "b" }], currentBranch: "main", recentCommitShas: ["b", "a"] },
    );
    assert.deepEqual(out, [{ branch: "dev", headA: "a", headB: "b", relation: "a_behind", count: null }]);
    assert.deepEqual(
      compareSetupBranches(
        { branches: [{ name: "x", head: "a" }], recentCommitShas: [] },
        { branches: [{ name: "y", head: "b" }], recentCommitShas: [] },
      ),
      [],
    );
  });
});
