import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import type { OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { isInternalHost, memberSafeRemoteKey, memberSafeWebUrl, redactInternalHosts, redactKnownHosts } from "@/lib/orca/remotes";
import { canonicalRemoteKey } from "@/lib/orca/v3/canonical-remote";
import { syncActorRole } from "./actor-role";
import { assertLinearTime } from "../linear-time";

const currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = {
  id: dalPath,
  filename: dalPath,
  loaded: true,
  exports: {
    getCurrentUser: async () => currentUser,
    getEnabledApps: async () => getEnabledAppKeys(db),
    isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
    can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
  },
} as unknown as NodeJS.Module;

const ids: Record<string, string> = {};
const refs: Record<string, string> = {};
let suffix = "";

const OWNER_PATH = "secret-team-r33";
const NAT64 = "64:ff9b:1:a00:0:100::";
const NAT64_URL = `http://[${NAT64}]/${OWNER_PATH}/r33-nat64.git`;
const NAT64_WEB = `http://[${NAT64}]/${OWNER_PATH}/r33-nat64`;
const SIXTO4_URL = `http://[2002:a00:1::]/${OWNER_PATH}/r33-alias.git`;
const ALIAS_WEB = `http://[2002:a00:1::]/${OWNER_PATH}/r33-alias`;
const LAB_HOST = "lab-r33.home.arpa";
const LAB_URL = `https://${LAB_HOST}/repo/project.git`;
const LAB_WEB = `https://${LAB_HOST}/repo/project`;
const ALIAS_NAMES = ["2002:a00:1::", "2002:0a00:0001::", "64:ff9b:1:a00:0:100::", "mirror-fe80::1", "2606:4700::1111", "build 12:34:56"] as const;

const NAT64_ISSUE_URL = `http://[${NAT64}]/${OWNER_PATH}/r33-nat64/issues/4`;
const NAT64_PR = {
  number: 9,
  title: `fix ${NAT64_URL}`,
  url: NAT64_URL,
  href: `http://[${NAT64}]:8443/${OWNER_PATH}/r33-nat64/pull/9?x[]=1#c`,
};
const NAT64_ISSUE = {
  number: 4,
  title: `issue http://[${NAT64}]/${OWNER_PATH}/r33-nat64/issues/4 on ${NAT64}`,
  url: NAT64_ISSUE_URL,
  href: NAT64_ISSUE_URL,
};
const LAB_PUBLIC_PR = {
  number: 1,
  title: "see https://[2001:db8::1]/org/repo/pull/1?tag[]=lab.home.arpa and svc.home.arpa.例子.com / 10.0.0.1.example.com",
  url: "https://[2001:db8::1]/org/repo/pull/1?tag[]=lab.home.arpa",
  href: "https://[2001:db8::1]:8443/org/repo/pull/1?tag[]=lab.home.arpa&x[0]=1#r1",
};
const LAB_PUBLIC_ISSUE_URL = "https://svc.home.arpa.例子.com/org/repo/issues/7?tag[]=lab.home.arpa";
const LAB_PUBLIC_ISSUE = {
  title: "svc.home.arpa.例子.com 与 10.0.0.1.example.com",
  url: LAB_PUBLIC_ISSUE_URL,
  href: LAB_PUBLIC_ISSUE_URL,
};
const LAB_INTERNAL_PR = {
  number: 2,
  title: "fix lab.home.arpa and 10.0.0.1 regression",
  url: "https://lab.home.arpa/repo/pull/2?tag[]=x",
  href: "https://lab.home.arpa/repo/pull/2?tag[]=x",
};

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

type SetupInput = { ref: string; displayName: string; projectKey?: string | null; remotes?: { name: string; url: string }[] };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string };

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], worktrees: WorktreeInput[] = []) {
  const head = "3333333333333333333333333333333333333333";
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.5.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: { installationId, runtimeId: `runtime-${installationId}`, name: instanceName, platform: "darwin", agents: [{ id: "codex", name: "Codex", isDefault: true }] },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: setups.map((s) => ({
      orcaRepoId: s.ref,
      orcaProjectId: s.projectKey ?? null,
      displayName: s.displayName,
      kind: "git",
      localPath: `/private/${s.ref}`,
      dirExists: true,
      remotes: s.remotes ?? [],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: head,
      branches: [{ name: "main", head, upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    })),
    worktrees: worktrees.map((w) => ({
      workspaceKey: w.workspaceKey,
      orcaRepoId: w.orcaRepoId,
      kind: "repo",
      name: w.name,
      branch: "main",
      headSha: head,
      isMain: false,
      isArchived: false,
      agents: [],
    })),
    bots: [],
    automations: [],
    runs: [],
    workers: [],
    sessions: [],
    usage: [],
    ports: [],
  } as never;
}

async function createNode(key: string, name: string, ownerId: string) {
  return db.orcaBridgeNode.create({
    data: { name, tokenHash: `qa-r33-${key}-${suffix}`, tokenPrefix: `oa_qa_r33${key}_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ownerId },
  });
}

const setupByRef = (ref: string) => db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: ref } });

function assertNoNeedles(value: unknown, needles: readonly string[], label: string) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${needle}`);
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r33-${suffix}`, name: "qa-r33", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r33-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());

  Object.assign(refs, {
    nat64: `r33-nat64-${suffix}`,
    lab: `r33-lab-${suffix}`,
    wtNat64: `wt-r33-nat64-${suffix}`,
    wtPublic: `wt-r33-public-${suffix}`,
    wtInternal: `wt-r33-internal-${suffix}`,
  });
  const aliasRefs = ALIAS_NAMES.map((_, index) => `r33-alias${index}-${suffix}`);
  const instV = `inst-r33-v-${suffix}`;

  const nodeV = await createNode("v", `R33ViewerNode_${suffix}`, ids.viewer);
  ids.nodeV = nodeV.id;

  await ingestBridgeSyncV3(db, nodeV, inventoryPayload(instV, `R33ViewerInst_${suffix}`, [
    { ref: refs.nat64, displayName: `R33Nat64_${suffix}`, remotes: [{ name: "origin", url: NAT64_URL }] },
    ...aliasRefs.map((ref, index) => ({ ref, displayName: ALIAS_NAMES[index], remotes: [{ name: "origin", url: SIXTO4_URL }] })),
    { ref: refs.lab, displayName: `R33Lab_${suffix}`, remotes: [{ name: "origin", url: LAB_URL }] },
  ], [
    { workspaceKey: refs.wtNat64, orcaRepoId: refs.nat64, name: `r33-nat64-wt-${suffix}` },
    { workspaceKey: refs.wtPublic, orcaRepoId: refs.lab, name: `r33-public-wt-${suffix}` },
    { workspaceKey: refs.wtInternal, orcaRepoId: refs.lab, name: `r33-internal-wt-${suffix}` },
  ]), new Date());

  const [nat64, lab] = await Promise.all([refs.nat64, refs.lab].map(setupByRef));
  const aliases = await Promise.all(aliasRefs.map(setupByRef));
  for (const setup of aliases) assert.equal(setup.projectId, aliases[0].projectId, "六个 alias 检出应归并到同一逻辑项目");
  Object.assign(ids, {
    setupNat64: nat64.id,
    setupLab: lab.id,
    instanceV: nat64.instanceId,
    logicalNat64: nat64.projectId!,
    logicalAlias: aliases[0].projectId!,
    logicalLab: lab.projectId!,
    repoNat64: nat64.legacyRepoId!,
    repoAlias: aliases[0].legacyRepoId!,
    repoLab: lab.legacyRepoId!,
  });

  await db.orcaProject.update({ where: { id: ids.logicalNat64 }, data: { webUrl: NAT64_WEB } });
  await db.orcaProject.update({ where: { id: ids.logicalAlias }, data: { webUrl: ALIAS_WEB } });
  await db.orcaProject.update({ where: { id: ids.logicalLab }, data: { webUrl: LAB_WEB } });

  await db.orcaWorktree.updateMany({
    where: { instanceId: ids.instanceV, workspaceKey: refs.wtNat64 },
    data: { linkedPrJson: JSON.stringify(NAT64_PR), linkedIssueJson: JSON.stringify(NAT64_ISSUE) },
  });
  await db.orcaWorktree.updateMany({
    where: { instanceId: ids.instanceV, workspaceKey: refs.wtPublic },
    data: { linkedPrJson: JSON.stringify(LAB_PUBLIC_PR), linkedIssueJson: JSON.stringify(LAB_PUBLIC_ISSUE) },
  });
  await db.orcaWorktree.updateMany({
    where: { instanceId: ids.instanceV, workspaceKey: refs.wtInternal },
    data: { linkedPrJson: JSON.stringify(LAB_INTERNAL_PR) },
  });

  const project = await db.project.create({
    data: { code: `QAR33${suffix}`.toUpperCase().slice(0, 20), name: "QA Round33 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
  });
  ids.project = project.id;
  const bind = (repoId: string, orcaProjectRefId: string, isPrimary = false) => db.projectOrcaBinding.create({
    data: { projectId: project.id, repoId, isPrimary, targetBranch: "main", orcaProjectRefId, createdById: ids.viewer },
  });
  await bind(ids.repoNat64, ids.logicalNat64, true);
  await bind(ids.repoAlias, ids.logicalAlias);
  await bind(ids.repoLab, ids.logicalLab);
});

after(async () => {
  await db.$disconnect();
});

type ListRow = {
  id: string;
  projectKey: string;
  primaryRemoteKey: string | null;
  remoteKeys: string[];
  displayName: string;
  aliases: string[];
  webUrl: string | null;
};
type LinkDto = { url?: string | null; href?: string | null; title?: string | null };
type DetailDto = {
  projectKey: string;
  primaryRemoteKey: string | null;
  displayName: string;
  aliases: string[];
  webUrl: string | null;
  setups: {
    orcaRepoId: string;
    displayName: string;
    pushRemoteKey: string | null;
    remotes: { name: string; url: string | null }[];
    worktrees: { workspaceKey: string; linkedPr: LinkDto | null; linkedIssue: LinkDto | null }[];
  }[];
};

describe("R33-M1 NAT64 成员投影", () => {
  it("成员列表与详情：RFC 8215 NAT64 的 key / URL / 链接文本全脱敏", async () => {
    const member = memberActor();
    const rows = await listLogicalProjects(db, member) as unknown as ListRow[];
    const memberRow = rows.find((p) => p.id === ids.logicalNat64);
    assert.ok(memberRow, "成员列表缺少 NAT64 逻辑项目");
    assert.equal(memberRow.projectKey, "git:内网地址/r33-nat64");
    assert.equal(memberRow.primaryRemoteKey, "git:内网地址/r33-nat64");
    assert.equal(memberRow.remoteKeys.includes("git:内网地址/r33-nat64"), true);
    assert.equal(memberRow.webUrl, null);

    const memberDetail = await getLogicalProject(db, member, ids.logicalNat64) as unknown as DetailDto;
    assert.equal(memberDetail.projectKey, "git:内网地址/r33-nat64");
    assert.equal(memberDetail.primaryRemoteKey, "git:内网地址/r33-nat64");
    assert.equal(memberDetail.webUrl, null);
    assert.ok(memberDetail.setups.length >= 1);
    for (const setup of memberDetail.setups) {
      assert.equal(setup.pushRemoteKey, "git:内网地址/r33-nat64");
      assert.equal(setup.remotes.every((r) => r.url === null), true, "成员侧 NAT64 远端 url 全置空");
    }
    const wt = memberDetail.setups.flatMap((s) => s.worktrees)[0];
    assert.ok(wt?.linkedPr && wt.linkedIssue, "详情缺少 NAT64 worktree 链接");
    assert.equal(wt.linkedPr.url ?? null, null);
    assert.equal(wt.linkedIssue.url ?? null, null);
    assert.equal(wt.linkedPr.href, "[内网地址]");
    assert.equal(wt.linkedPr.title, "fix [内网地址]");
    assert.equal(wt.linkedIssue.href, "[内网地址]");
    assert.equal(wt.linkedIssue.title, "issue [内网地址] on 内网地址");
    assertNoNeedles([memberRow, memberDetail], ["64:ff9b", "ff9b:1", "a00:0:100", OWNER_PATH], "成员 NAT64 投影");
  });

  it("所有者投影：保留 canonical 原始 key、远端 URL 与 webUrl", async () => {
    const canonical = canonicalRemoteKey(NAT64_URL);
    assert.equal(canonical, `git:[${NAT64}]/${OWNER_PATH}/r33-nat64`);
    const ownerRows = await listLogicalProjects(db, viewerActor()) as unknown as ListRow[];
    const ownerRow = ownerRows.find((p) => p.id === ids.logicalNat64);
    assert.ok(ownerRow, "所有者列表缺少 NAT64 逻辑项目");
    assert.equal(ownerRow.projectKey, canonical);
    assert.equal(ownerRow.primaryRemoteKey, canonical);
    assert.equal(ownerRow.webUrl, NAT64_WEB);

    const detail = await getLogicalProject(db, viewerActor(), ids.logicalNat64) as unknown as DetailDto;
    assert.equal(detail.projectKey, canonical);
    assert.equal(detail.primaryRemoteKey, canonical);
    assert.equal(detail.webUrl, NAT64_WEB);
    const setup = detail.setups.find((s) => s.orcaRepoId === refs.nat64);
    assert.ok(setup);
    assert.equal(setup.pushRemoteKey, canonical);
    assert.equal(setup.remotes.find((r) => r.name === "origin")?.url, NAT64_URL);
  });
});

describe("R33-M2 无括号 IPv6 检出名与别名成员投影", () => {
  const needles = ["2002:a00", "2002:0a00", "64:ff9b", "fe80::1", "a00:0:100"];

  it("成员列表与详情：内网字面量整条脱敏，公网 IPv6 与时间戳原样保留", async () => {
    const member = memberActor();
    const rows = await listLogicalProjects(db, member) as unknown as ListRow[];
    const memberRow = rows.find((p) => p.id === ids.logicalAlias);
    assert.ok(memberRow, "成员列表缺少 alias 逻辑项目");
    const memberDetail = await getLogicalProject(db, member, ids.logicalAlias) as unknown as DetailDto;
    for (const visible of [[memberRow.displayName, ...memberRow.aliases], [memberDetail.displayName, ...memberDetail.aliases]]) {
      for (const entry of visible) {
        assert.equal(needles.some((n) => entry.includes(n)), false, `成员可见名称泄露 ${entry}`);
      }
      assert.equal(visible.includes("2606:4700::1111"), true);
      assert.equal(visible.includes("build 12:34:56"), true);
    }
    assert.deepEqual(
      memberDetail.setups.map((s) => s.displayName).sort(),
      ["2606:4700::1111", "build 12:34:56", "mirror-内网地址", "内网地址", "内网地址", "内网地址"].sort(),
    );
    assert.equal(memberRow.projectKey, "git:内网地址/r33-alias");
    assert.equal(memberDetail.projectKey, "git:内网地址/r33-alias");
    assertNoNeedles([memberRow, memberDetail], [...needles, OWNER_PATH], "成员 alias 投影");
  });

  it("所有者投影：六个原始检出名与 6to4 canonical key 原样保留", async () => {
    const ownerRows = await listLogicalProjects(db, viewerActor()) as unknown as ListRow[];
    const ownerRow = ownerRows.find((p) => p.id === ids.logicalAlias);
    assert.ok(ownerRow, "所有者列表缺少 alias 逻辑项目");
    const detail = await getLogicalProject(db, viewerActor(), ids.logicalAlias) as unknown as DetailDto;
    for (const visible of [[ownerRow.displayName, ...ownerRow.aliases], [detail.displayName, ...detail.aliases]]) {
      for (const name of ALIAS_NAMES) assert.equal(visible.includes(name), true, `所有者可见名称缺少 ${name}`);
    }
    const canonical = `git:[2002:a00:1::]/${OWNER_PATH}/r33-alias`;
    assert.equal(ownerRow.projectKey, canonical);
    assert.equal(detail.projectKey, canonical);
  });
});

describe("R33-M3 公网 URL 内括号与整 token 边界", () => {
  it("成员详情：公网 worktree 链接深等于输入，内网链接脱敏", async () => {
    const detail = await getLogicalProject(db, memberActor(), ids.logicalLab) as unknown as DetailDto;
    const worktrees = detail.setups.flatMap((s) => s.worktrees);
    const publicWt = worktrees.find((w) => w.workspaceKey === refs.wtPublic);
    const internalWt = worktrees.find((w) => w.workspaceKey === refs.wtInternal);
    assert.ok(publicWt && internalWt, "缺少两个 lab worktree");
    assert.deepEqual(publicWt.linkedPr, LAB_PUBLIC_PR);
    assert.deepEqual(publicWt.linkedIssue, LAB_PUBLIC_ISSUE);
    assert.ok(internalWt.linkedPr);
    assert.equal(internalWt.linkedPr.url ?? null, null);
    assert.equal(internalWt.linkedPr.href, "[内网地址]");
    assert.equal(internalWt.linkedPr.title, "fix 内网地址 and 内网地址 regression");
  });
});

describe("R33 纯函数文本脱敏", () => {
  it("公网 URL / 公网后缀 / 时间戳 / 版本号 / 作用域运算符原样保留", () => {
    for (const unchanged of [
      "https://[2001:db8::1]/org/repo/pull/1?tag[]=lab.home.arpa",
      "see https://[2001:db8::1]:8443/org/repo/pull/1?tag[]=lab.home.arpa&x[0]=10.0.0.1#c and more",
      "svc.home.arpa.例子.com",
      "见 svc.home.arpa.例子.com 与 10.0.0.1.example.com。",
      "https://svc.home.arpa.例子.com/a?b[]=1",
      "2606:4700::1111",
      "build 12:34:56 at 2026-12-13T12:34:56.789Z",
      "aa:bb:cc:dd:ee:ff",
      "std::vector Foo::bar a::b x :: Int",
      "v1.2.3 10.5 秒 3.14 2026.12.13 1.2.3.4.5 172.40.1.1",
      "update .env.local",
      "a[::2] b[::-1] c[::] d[1::2] f(x)[::2] arr[1:2]",
      "(https://en.wikipedia.org/wiki/Foo_(bar))",
      "[PR](https://github.com/a/b/pull/1)。",
      "8.8.8.8:53 example.com:8080",
      "git@github.com:acme/x.git",
      // 分类只看 128 位数值：文档前缀 2001:db8::/32 下的点分写法与 WHATWG 归一化后的十六进制写法同为公网
      "http://[2001:db8::10.0.0.1]/x",
      "http://[2001:db8::a00:1]/x",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
    }
  });

  it("内网 IPv6 / 域名 / IPv4 / SCP 幂等脱敏", () => {
    const redactions: [string, string][] = [
      ["2002:a00:1::", "内网地址"],
      ["2002:0a00:0001::", "内网地址"],
      ["64:ff9b:1:a00:0:100::", "内网地址"],
      ["fe80::1", "内网地址"],
      ["FE80::1%eth0 down", "内网地址 down"],
      ["地址fe80::1不通", "地址内网地址不通"],
      ["mirror-2002:a00:1::", "mirror-内网地址"],
      ["host:fe80::1", "host:内网地址"],
      ["addr fe80::1: down", "addr 内网地址: down"],
      ["::1", "内网地址"],
      ["::ffff:10.0.0.1", "内网地址"],
      ["lab.home.arpa", "内网地址"],
      ["内网：lab.home.arpa 挂了", "内网：内网地址 挂了"],
      ["文件.home.arpa", "内网地址"],
      ["10.0.0.1", "内网地址"],
      ["地址是10.0.0.1。", "地址是内网地址。"],
      ["IP:10.0.0.1:8080 ok", "IP:内网地址 ok"],
      ["mirror-10.0.0.1", "mirror-内网地址"],
      ["10.0.0.1-10.0.0.9", "内网地址-内网地址"],
      ["1:2:10.0.0.1", "1:2:内网地址"],
      ["https://lab.home.arpa/x?tag[]=1", "[内网地址]"],
      ["[a](https://github.com/y)和[b](https://lab.home.arpa/x)", "[a](https://github.com/y)和[b]([内网地址])"],
      ["https://github.com/a/b，内网 lab.home.arpa", "https://github.com/a/b，内网 内网地址"],
      ["git@github.com:a/b，lab.home.arpa", "git@github.com:a/b，内网地址"],
      ["git@lab.home.arpa:team/repo.git", "[内网地址]"],
      ["http://[2001:db8::5efe:10.0.0.1]/x", "[内网地址]"],
      ["http://[2001:db8::5efe:a00:1]/x", "[内网地址]"],
      ["http://[64:ff9b:1:a00:0:100::]:3000/x?y[]=1", "[内网地址]"],
      ["host[fe80::1]:22 down", "host[内网地址] down"],
      ["x[::ffff:10.0.0.1]", "x[内网地址]"],
      ["[fe80::1%eth0]:22 and [fd00::1]", "[内网地址] and [内网地址]"],
    ];
    for (const [input, output] of redactions) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
    }
    assert.equal(redactKnownHosts("nas-repo nasa nas nas:22 连接 nas 失败", ["nas"]), "nas-repo nasa 内网地址 内网地址 连接 内网地址 失败");
  });

  it("isInternalHost / memberSafeRemoteKey / memberSafeWebUrl 分类", () => {
    for (const host of ["64:ff9b:1:a00:0:100::", "[64:ff9b:1:a00:0:100::]", "64:ff9b:1::", "64:ff9b:1:ffff:ffff:ffff:ffff:ffff", "64:ff9b::10.0.0.1", "64:ff9b::a00:1", "100::1", "100:0:0:1::1", "fec0::1", "ff02::1", "2001:2::1", "2001:10::1", "2001:0:a00:1::1", "2001:db8::5efe:10.0.0.1", "2001:db8::200:5efe:c0a8:1", "2001:db8::5efe:a00:1", "2002:a00:1::", "2002:0a00:0001::", "fe80::1", "5f00::1", "198.18.0.1", "192.0.0.8", "文件服务器", "git_server"]) {
      assert.equal(isInternalHost(host), true, `${host} 应判内网`);
    }
    for (const host of ["2001:db8::1", "2001:db8::10.0.0.1", "2001:db8::a00:1", "2606:4700::1111", "64:ff9b::8.8.8.8", "64:ff9b:2::1", "2002:808:808::", "2001:db8::5efe:8.8.8.8", "2001:20::1", "100:0:0:2::1", "3fff::1", "198.17.0.1", "192.0.2.1", "svc.home.arpa.例子.com", "10.0.0.1.example.com", "github.com"]) {
      assert.equal(isInternalHost(host), false, `${host} 应判公网`);
    }
    assert.equal(memberSafeRemoteKey("git:[64:ff9b:1:a00:0:100::]/org/repo"), "git:内网地址/repo");
    assert.equal(memberSafeRemoteKey("git:2002:a00:1::/org/repo"), "git:内网地址/repo");
    assert.equal(memberSafeRemoteKey("git:[2001:db8::1]/org/repo"), "git:[2001:db8::1]/org/repo");
    assert.equal(memberSafeWebUrl("http://[64:ff9b:1:a00:0:100::]/org/repo"), null);
    assert.equal(memberSafeWebUrl("https://[2001:db8::1]/org/repo?tag[]=lab.home.arpa"), "https://[2001:db8::1]/org/repo?tag[]=lab.home.arpa");
  });

  it("病态重复输入保持线性时间", async () => {
    const inputs: ((k: number) => string)[] = [(k) => "a:".repeat(2500 * k), (k) => "a.".repeat(2500 * k), (k) => `${"a-".repeat(2500 * k)}:1::`, (k) => "10.0.0.1-".repeat(625 * k)];
    for (const input of inputs) await assertLinearTime(`redactInternalHosts ${input(1).slice(0, 12)}…`, redactInternalHosts, input, 8);
  });
});
