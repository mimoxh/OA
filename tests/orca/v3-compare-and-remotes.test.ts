import test from "node:test";
import assert from "node:assert/strict";
import { compareSetupBranches } from "@/lib/orca/v3/branch-compare";
import { orcaCompareText } from "@/lib/orca/v3/ui-shared";
import { providerLabelOf } from "@/lib/orca/v3/view-helpers";

// 拓扑：win 领先 mac 2 个提交。win.recent = [W2, W1, M0, M1, M2]（newest-first），mac.recent = [M0, M1, M2]
const M0 = "aa00000000000000000000000000000000000001";
const M1 = "aa00000000000000000000000000000000000002";
const M2 = "aa00000000000000000000000000000000000003";
const W1 = "bb00000000000000000000000000000000000001";
const W2 = "bb00000000000000000000000000000000000002";
const winSetup = { branches: [{ name: "main", head: W2 }], currentBranch: "main", recentCommitShas: [W2, W1, M0, M1, M2] };
const macSetup = { branches: [{ name: "main", head: M0 }], currentBranch: "main", recentCommitShas: [M0, M1, M2] };

test("compare: win ahead 2 / mac behind 2 — directions mirror each other", () => {
  const winVsMac = compareSetupBranches(winSetup, macSetup).find((x) => x.branch === "main")!;
  assert.equal(winVsMac.relation, "a_ahead");
  assert.equal(winVsMac.count, 2);
  const macVsWin = compareSetupBranches(macSetup, winSetup).find((x) => x.branch === "main")!;
  assert.equal(macVsWin.relation, "a_behind");
  assert.equal(macVsWin.count, 2);
});

test("compare: identical heads → in_sync", () => {
  const cmp = compareSetupBranches(macSetup, { ...macSetup }).find((x) => x.branch === "main")!;
  assert.equal(cmp.relation, "in_sync");
});

test("compare: diverged when neither head in the other history but a shared commit exists", () => {
  const N0 = "cc00000000000000000000000000000000000001";
  const N1 = "dd00000000000000000000000000000000000001";
  const C0 = "ee00000000000000000000000000000000000001";
  const a = { branches: [{ name: "main", head: N0 }], currentBranch: "main", recentCommitShas: [N0, C0] };
  const b = { branches: [{ name: "main", head: N1 }], currentBranch: "main", recentCommitShas: [N1, C0] };
  assert.equal(compareSetupBranches(a, b).find((x) => x.branch === "main")!.relation, "diverged");
  assert.equal(compareSetupBranches(b, a).find((x) => x.branch === "main")!.relation, "diverged");
});

test("orcaCompareText: never renders 领先/落后 0 or ?", () => {
  assert.equal(orcaCompareText({ relation: "a_ahead", count: 2 }), "领先 2 个提交");
  assert.equal(orcaCompareText({ relation: "ahead", count: 2 }), "领先 2 个提交");
  assert.equal(orcaCompareText({ relation: "a_behind", count: 2 }), "落后 2 个提交");
  assert.equal(orcaCompareText({ relation: "behind", count: 2 }), "落后 2 个提交");
  assert.equal(orcaCompareText({ relation: "a_ahead", count: 0 }), "领先");
  assert.equal(orcaCompareText({ relation: "a_behind", count: null }), "落后");
  assert.equal(orcaCompareText({ relation: "in_sync", count: null }), "一致");
  assert.equal(orcaCompareText({ relation: "same", count: null }), "一致");
  assert.equal(orcaCompareText({ relation: "diverged", count: null }), "已分叉");
  assert.equal(orcaCompareText({ relation: "unknown", count: null }), null);
  assert.equal(orcaCompareText(null), null);
});

test("providerLabelOf: LAN/self-hosted keys are Forgejo, not 其他", () => {
  assert.equal(providerLabelOf("git:192.168.124.220/mimox/oa"), "Forgejo");
  assert.equal(providerLabelOf("git:10.0.0.8/mimox/oa"), "Forgejo");
  assert.equal(providerLabelOf("git:172.16.5.4/mimox/oa"), "Forgejo");
  assert.equal(providerLabelOf("git:forgejo.lan/mimox/oa"), "Forgejo");
  assert.equal(providerLabelOf("git:nas.local/mimox/oa"), "Forgejo");
  assert.equal(providerLabelOf("http://192.168.124.220:3000/mimox/OA.git"), "Forgejo");
  assert.equal(providerLabelOf("github:mimox/oa"), "GitHub");
  assert.equal(providerLabelOf("git:github.com/mimox/oa"), "GitHub");
  assert.equal(providerLabelOf("git:gitlab.com/mimox/oa"), "GitLab");
  assert.equal(providerLabelOf("git:bitbucket.org/mimox/oa"), "其他");
  assert.equal(providerLabelOf(null), "其他");
});
