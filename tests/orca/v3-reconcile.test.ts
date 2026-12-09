import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeSetupRemotes } from "@/lib/orca/v3/canonical-remote";
import { reconcileOrcaProjects } from "@/lib/orca/v3/reconcile";
import type { SetupFacts } from "@/lib/orca/v3/types";
import { REAL_24_SETUPS } from "./v3-fixture";

function setup(partial: Partial<SetupFacts> & Pick<SetupFacts, "ref">): SetupFacts {
  return {
    installationId: "inst-a",
    displayName: partial.ref,
    kind: "git",
    remotes: [],
    rootCommits: [],
    recentCommitShas: [],
    lastActivityAt: 0,
    ...partial,
  };
}

const gh = (path: string) => [{ name: "origin", url: `https://github.com/${path}.git` }];

describe("v3 reconcileOrcaProjects 规则 0/1/A/B/C", () => {
  it("规则 0：folder 永远 singleton，不参与自动合并或建议", () => {
    const out = reconcileOrcaProjects({
      setups: [
        setup({ ref: "a", kind: "folder", installationId: "i1" }),
        setup({ ref: "b", kind: "folder", installationId: "i2" }),
      ],
    });
    assert.equal(out.groups.length, 2);
    assert.ok(out.groups.every((g) => g.kind === "folder" && g.setupRefs.length === 1));
    assert.equal(out.suggestions.length, 0);
  });

  it("规则 1：无远端 git 是 local_git singleton；root commit 相交只给 LOCAL_GIT_ROOT 建议", () => {
    const out = reconcileOrcaProjects({
      setups: [
        setup({ ref: "local", rootCommits: ["root1"] }),
        setup({ ref: "remote", rootCommits: ["root1"], remotes: gh("acme/x") }),
      ],
    });
    const local = out.groups.find((g) => g.setupRefs.includes("local"));
    assert.equal(local?.kind, "local_git");
    assert.equal(local?.key, "local-git:inst-a:local");
    assert.deepEqual(out.suggestions.map((s) => s.rule), ["LOCAL_GIT_ROOT"]);
  });

  it("规则 A：相同 primaryKey 直接跨机合并，无需 commit lineage", () => {
    const out = reconcileOrcaProjects({
      setups: [
        setup({ ref: "a", installationId: "i1", remotes: gh("acme/x"), lastActivityAt: 10 }),
        setup({ ref: "b", installationId: "i2", remotes: gh("acme/x"), displayName: "X", lastActivityAt: 20 }),
      ],
    });
    assert.equal(out.groups.length, 1);
    assert.equal(out.groups[0].key, "github:acme/x");
    assert.equal(out.groups[0].displayName, "X");
    assert.equal(out.groups[0].crossMachine, true);
    assert.equal(out.suggestions.length, 0);
  });

  it("规则 B：primary ∈ remoteKeys 且 lineage 相交才合并；无 lineage 给 B_NO_LINEAGE", () => {
    const a = setup({ ref: "a", remotes: gh("acme/shared"), recentCommitShas: ["c1"] });
    const b = setup({
      ref: "b",
      installationId: "i2",
      orcaProjectId: "github:other/main",
      remotes: [
        { name: "origin", url: "https://github.com/other/main.git" },
        { name: "mirror", url: "https://github.com/acme/shared.git" },
      ],
      recentCommitShas: ["c1"],
    });
    const merged = reconcileOrcaProjects({ setups: [a, b] });
    assert.equal(merged.groups.length, 1);
    assert.equal(merged.suggestions.length, 0);

    const noProof = reconcileOrcaProjects({ setups: [{ ...a, recentCommitShas: [] }, { ...b, recentCommitShas: [] }] });
    assert.equal(noProof.groups.length, 2);
    assert.deepEqual(noProof.suggestions.map((s) => s.rule), ["B_NO_LINEAGE"]);
  });

  it("规则 C：普通 remoteKeys 交集不同组时只给 C_REMOTE_OVERLAP", () => {
    const out = reconcileOrcaProjects({
      setups: [
        setup({
          ref: "a",
          remotes: [
            { name: "origin", url: "https://github.com/a/main.git" },
            { name: "mirror", url: "https://github.com/shared/mirror.git" },
          ],
        }),
        setup({
          ref: "b",
          installationId: "i2",
          remotes: [
            { name: "origin", url: "https://github.com/b/main.git" },
            { name: "mirror", url: "https://github.com/shared/mirror.git" },
          ],
        }),
      ],
    });
    assert.equal(out.groups.length, 2);
    assert.deepEqual(out.suggestions.map((s) => s.rule), ["C_REMOTE_OVERLAP"]);
  });
});

describe("v3 reconcile overrides 与 suggestion 状态", () => {
  const base = [
    setup({ ref: "a", remotes: gh("acme/x"), displayName: "A", lastActivityAt: 1 }),
    setup({ ref: "b", installationId: "i2", remotes: gh("acme/x"), displayName: "B", lastActivityAt: 2 }),
    setup({ ref: "c", installationId: "i3", remotes: gh("acme/y"), displayName: "C" }),
  ];

  it("SPLIT 胜过自动 A 合并；后续 MERGE 可取消 SPLIT，之后更新的 SPLIT 又可取消 MERGE", () => {
    const splitOut = reconcileOrcaProjects({
      setups: base.slice(0, 2),
      overrides: [{ kind: "SPLIT", setupRefA: "a", createdAt: 1 }],
    });
    assert.equal(splitOut.groups.length, 2);
    assert.ok(splitOut.groups.some((g) => g.key === "split:a"));

    const mergeOut = reconcileOrcaProjects({
      setups: base.slice(0, 2),
      overrides: [
        { kind: "SPLIT", setupRefA: "a", createdAt: 1 },
        { kind: "MERGE", setupRefA: "a", setupRefB: "b", createdAt: 2 },
      ],
    });
    assert.equal(mergeOut.groups.length, 1);

    const latestSplit = reconcileOrcaProjects({
      setups: base.slice(0, 2),
      overrides: [
        { kind: "MERGE", setupRefA: "a", setupRefB: "b", createdAt: 1 },
        { kind: "SPLIT", setupRefA: "a", createdAt: 2 },
      ],
    });
    assert.equal(latestSplit.groups.length, 2);
  });

  it("MERGE 强制合并不相干 Setup；RENAME 最新生效且空名称清除", () => {
    const out = reconcileOrcaProjects({
      setups: [base[0], base[2]],
      overrides: [
        { kind: "MERGE", setupRefA: "a", setupRefB: "c", createdAt: 1 },
        { kind: "RENAME", setupRefA: "a", customName: "统一研发", createdAt: 2 },
      ],
    });
    assert.equal(out.groups.length, 1);
    assert.equal(out.groups[0].displayName, "统一研发");
    assert.equal(out.groups[0].customName, "统一研发");

    const cleared = reconcileOrcaProjects({
      setups: [base[0], base[2]],
      overrides: [
        { kind: "MERGE", setupRefA: "a", setupRefB: "c", createdAt: 1 },
        { kind: "RENAME", setupRefA: "a", customName: "统一研发", createdAt: 2 },
        { kind: "RENAME", setupRefA: "a", customName: "", createdAt: 3 },
      ],
    });
    assert.equal(cleared.groups[0].customName, null);
  });

  it("ACCEPTED/IGNORED 不进入新建议；失效 PENDING 进入 stalePairKeys", () => {
    const setups = [
      setup({ ref: "a", rootCommits: ["r"], remotes: [] }),
      setup({ ref: "b", rootCommits: ["r"], remotes: gh("acme/x") }),
    ];
    const out = reconcileOrcaProjects({
      setups,
      suggestionStates: [
        { pairKey: "a|b", status: "IGNORED" },
        { pairKey: "old|pair", status: "PENDING" },
      ],
    });
    assert.equal(out.suggestions.length, 0);
    assert.deepEqual(out.stalePairKeys, ["old|pair"]);
  });

  it("输出对输入顺序稳定且确定性", () => {
    const a = reconcileOrcaProjects({ setups: REAL_24_SETUPS });
    const b = reconcileOrcaProjects({ setups: [...REAL_24_SETUPS].reverse() });
    assert.deepEqual(b, a);
  });
});

describe("v3 reconcile 真实 24 Setup 脱敏夹具", () => {
  it("得到 19 组：5 个跨机 git、9 个单机 git、1 个 local_git、4 个 folder、0 建议", () => {
    const out = reconcileOrcaProjects({ setups: REAL_24_SETUPS });
    assert.equal(out.groups.length, 19);
    assert.equal(out.suggestions.length, 0);
    const cross = out.groups.filter((g) => g.crossMachine).sort((a, b) => a.displayName.localeCompare(b.displayName));
    assert.equal(cross.length, 5);
    assert.deepEqual(
      new Set(cross.map((g) => g.displayName)),
      new Set(["NBase", "OA", "career-ops", "skills_manager", "freight_information_image_recognition"]),
    );
    assert.ok(cross.some((g) => g.aliases.includes("货运识别") || g.displayName === "货运识别"));
    assert.equal(out.groups.filter((g) => g.kind === "git" && !g.crossMachine).length, 9);
    assert.equal(out.groups.filter((g) => g.kind === "local_git").length, 1);
    assert.equal(out.groups.filter((g) => g.kind === "folder").length, 4);
    assert.equal(out.groups.find((g) => g.displayName === "devin_game")?.kind, "local_git");

    const damail = out.groups.find((g) => g.key === "github:gopkg-dev/damail");
    assert.ok(damail, "damail_desktop 应以上游 canonical key 成组");
    assert.equal(damail.displayName, "damail_desktop");
    assert.ok(damail.aliases.includes("damail"));
    const damailSetup = REAL_24_SETUPS.find((x) => x.displayName === "damail_desktop")!;
    const damailFacts = describeSetupRemotes(damailSetup);
    assert.equal(damailFacts.isFork, true);
    assert.equal(damailFacts.pushRemoteKey, "github:mimoxh/damail_desktop");
  });
});
