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
import {
  isInternalHost,
  isInternalWebUrl,
  isNonPublicRemoteUrl,
  memberSafeRemoteKey,
  memberSafeWebUrl,
  parseGitRemote,
  redactInternalHosts,
  redactKnownHosts,
  remoteUrlHost,
  stripKnownHostsDeep,
} from "@/lib/orca/remotes";
import { canonicalRemoteKey } from "@/lib/orca/v3/canonical-remote";
import { memberSafeProjectIdentity } from "@/lib/orca/v3/project-identity";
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

const OWNER_PATH = "secret-team-r34";

/** 标准 IPv4 内嵌 IPv6：literal 是 Bridge 上报的原始写法，needles 是原始写法与 WHATWG 归一化写法里都不许出现在成员投影的片段。 */
const EMBEDDED = [
  { slug: "nat64", literal: "64:ff9b:1:a00:0:100::", needles: ["64:ff9b", "a00:0:100"] },
  { slug: "mapped", literal: "::ffff:10.0.0.1", needles: ["::ffff", "10.0.0.1", "a00:1"] },
  { slug: "sixto4", literal: "2002:a00:1::", needles: ["2002:a00"] },
  { slug: "isatap", literal: "2001:db8::5efe:10.0.0.1", needles: ["5efe", "10.0.0.1", "a00:1"] },
] as const;
const embeddedRemote = (c: { slug: string; literal: string }) => `http://[${c.literal}]/${OWNER_PATH}/r34-${c.slug}.git`;
const embeddedPrUrl = (c: { slug: string; literal: string }) => `http://[${c.literal}]/${OWNER_PATH}/r34-${c.slug}/pull/9`;
const embeddedIssueUrl = (c: { slug: string; literal: string }) => `http://[${c.literal}]:8443/${OWNER_PATH}/r34-${c.slug}/issues/4`;

/** 文档前缀下的点分写法：128 位数值是公网，入库前、归一化后与成员投影都必须按公网处理。 */
const DOC_REMOTE = "http://[2001:db8::10.0.0.1]/org-r34/r34-doc.git";
const DOC_PR_URL = "http://[2001:db8::10.0.0.1]/org-r34/r34-doc/pull/3";

const ZONE_REMOTE = `git@[2001:db8::1%eth0]:${OWNER_PATH}/r34-zone.git`;
const ZONE_NAMES = ["[2001:db8::1%eth0]", "[2001:db8::1%25eth0]", "2001:db8::1%eth0", "fe80::1%en0", "2001:db8::1", "zone 12:34:56"] as const;
const ZONE_NEEDLES = ["%eth0", "%25eth0", "%en0", "fe80::1", OWNER_PATH];

const PAREN_URL = "https://example.com/p?note=ok)&tag=lab.home.arpa";
const IDNA_ISSUE_URL = "https://svc.home.arpa例子.com/org/repo/issues/7";
const IDNA_TITLE = "svc.home.arpa例子.com 与 svc.home.arpa.例子.com / 10.0.0.1.example.com";

type LinkInput = { number?: number; url?: string; title?: string };
type SetupInput = { ref: string; displayName: string; remotes: { name: string; url: string }[] };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string; linkedPr?: LinkInput; linkedIssue?: LinkInput };

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], worktrees: WorktreeInput[]) {
  const head = "3434343434343434343434343434343434343434";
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
      orcaProjectId: null,
      displayName: s.displayName,
      kind: "git",
      localPath: `/private/${s.ref}`,
      dirExists: true,
      remotes: s.remotes,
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
      ...(w.linkedPr ? { linkedPr: w.linkedPr } : {}),
      ...(w.linkedIssue ? { linkedIssue: w.linkedIssue } : {}),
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

const setupByRef = (ref: string) => db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: ref } });
const worktreeByKey = (workspaceKey: string) => db.orcaWorktree.findFirstOrThrow({ where: { workspaceKey } });
const storedRemoteUrl = (remotesJson: string) => (JSON.parse(remotesJson) as { name: string; url: string }[])[0].url;

function assertNoNeedles(value: unknown, needles: readonly string[], label: string) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${needle}`);
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r34-${suffix}`, name: "qa-r34", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r34-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());

  for (const c of EMBEDDED) {
    refs[c.slug] = `r34-${c.slug}-${suffix}`;
    refs[`wt-${c.slug}`] = `wt-r34-${c.slug}-${suffix}`;
  }
  Object.assign(refs, {
    doc: `r34-doc-${suffix}`,
    pub: `r34-pub-${suffix}`,
    wtDoc: `wt-r34-doc-${suffix}`,
    wtZone: `wt-r34-zone-${suffix}`,
    wtParen: `wt-r34-paren-${suffix}`,
    wtIdna: `wt-r34-idna-${suffix}`,
    wtMarkdown: `wt-r34-markdown-${suffix}`,
  });
  const zoneRefs = ZONE_NAMES.map((_, index) => `r34-zone${index}-${suffix}`);
  const node = await db.orcaBridgeNode.create({
    data: { name: `R34ViewerNode_${suffix}`, tokenHash: `qa-r34-v-${suffix}`, tokenPrefix: `oa_qa_r34v_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.viewer },
  });

  // 全部数据经真实 ingest 入库：远端 URL、PR / Issue 的 url 与 title 都走 Bridge 上报路径（parseGitRemote / safeExternalWebUrl 的 WHATWG 归一化）
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r34-v-${suffix}`, `R34ViewerInst_${suffix}`, [
    ...EMBEDDED.map((c) => ({ ref: refs[c.slug], displayName: `R34_${c.slug}_${suffix}`, remotes: [{ name: "origin", url: embeddedRemote(c) }] })),
    { ref: refs.doc, displayName: `R34Doc_${suffix}`, remotes: [{ name: "origin", url: DOC_REMOTE }] },
    ...zoneRefs.map((ref, index) => ({ ref, displayName: ZONE_NAMES[index], remotes: [{ name: "origin", url: ZONE_REMOTE }] })),
    { ref: refs.pub, displayName: `R34Pub_${suffix}`, remotes: [{ name: "origin", url: `https://github.com/acme-r34-${suffix}/r34-pub.git` }] },
  ], [
    ...EMBEDDED.map((c) => ({
      workspaceKey: refs[`wt-${c.slug}`],
      orcaRepoId: refs[c.slug],
      name: `r34-${c.slug}-wt-${suffix}`,
      linkedPr: { number: 9, url: embeddedPrUrl(c), title: `fix ${embeddedPrUrl(c)} on ${c.literal}` },
      linkedIssue: { number: 4, url: embeddedIssueUrl(c), title: `issue [${c.literal}]:8443 down` },
    })),
    { workspaceKey: refs.wtDoc, orcaRepoId: refs.doc, name: `r34-doc-wt-${suffix}`, linkedPr: { number: 3, url: DOC_PR_URL, title: `see ${DOC_PR_URL}` } },
    {
      workspaceKey: refs.wtZone,
      orcaRepoId: zoneRefs[0],
      name: `r34-zone-wt-${suffix}`,
      linkedPr: { number: 5, url: "http://[fe80::1%25en0]/x/pull/5", title: "scoped [2001:db8::1%eth0] / [2001:db8::1%25eth0] / 2001:db8::1%eth0 / fe80::1%en0 与公网 2001:db8::1" },
    },
    {
      workspaceKey: refs.wtParen,
      orcaRepoId: refs.pub,
      name: `r34-paren-wt-${suffix}`,
      linkedPr: { number: 1, url: PAREN_URL, title: `see ${PAREN_URL} now` },
      linkedIssue: { number: 2, url: PAREN_URL, title: PAREN_URL },
    },
    {
      workspaceKey: refs.wtIdna,
      orcaRepoId: refs.pub,
      name: `r34-idna-wt-${suffix}`,
      linkedPr: { number: 8, url: "https://10.0.0.1.example.com/org/repo/pull/8", title: "见 svc.home.arpa例子.com。" },
      linkedIssue: { number: 7, url: IDNA_ISSUE_URL, title: IDNA_TITLE },
    },
    {
      workspaceKey: refs.wtMarkdown,
      orcaRepoId: refs.pub,
      name: `r34-markdown-wt-${suffix}`,
      linkedPr: { number: 6, url: "https://example.com/p", title: "[link](https://example.com/p) 与 (https://example.com/p) 之外 lab.home.arpa" },
      linkedIssue: { number: 10, url: "https://lab.home.arpa/p", title: "[b](https://lab.home.arpa/p) (https://lab.home.arpa/p) 内网：lab.home.arpa 与 10.0.0.1" },
    },
  ]), new Date());

  const project = await db.project.create({
    data: { code: `QAR34${suffix}`.toUpperCase().slice(0, 20), name: "QA Round34 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
  });
  let first = true;
  const bind = async (key: string, ref: string) => {
    const setup = await setupByRef(ref);
    ids[`logical-${key}`] = setup.projectId!;
    // webUrl 取 ingest 同一入口 parseGitRemote 从上报远端推出的浏览地址
    const reported = (JSON.parse(setup.remotesJson) as { name: string; url: string }[])[0];
    await db.orcaProject.update({ where: { id: setup.projectId! }, data: { webUrl: parseGitRemote(reported.name, reported.url).webUrl } });
    await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: setup.legacyRepoId!, isPrimary: first, targetBranch: "main", orcaProjectRefId: setup.projectId!, createdById: ids.viewer },
    });
    first = false;
  };
  for (const c of EMBEDDED) await bind(c.slug, refs[c.slug]);
  await bind("doc", refs.doc);
  await bind("zone", zoneRefs[0]);
  await bind("pub", refs.pub);
  const zoneSetups = await Promise.all(zoneRefs.map(setupByRef));
  for (const setup of zoneSetups) assert.equal(setup.projectId, ids["logical-zone"], "六个 zone 检出应归并到同一逻辑项目");
});

after(async () => {
  await db.$disconnect();
});

type ListRow = { id: string; projectKey: string; primaryRemoteKey: string | null; remoteKeys: string[]; displayName: string; aliases: string[]; webUrl: string | null };
type LinkDto = { number?: number | null; url?: string | null; href?: string | null; title?: string | null };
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

const memberList = async () => await listLogicalProjects(db, memberActor()) as unknown as ListRow[];
const memberDetail = async (id: string) => await getLogicalProject(db, memberActor(), id) as unknown as DetailDto;
const ownerDetail = async (id: string) => await getLogicalProject(db, viewerActor(), id) as unknown as DetailDto;
const worktreeOf = (detail: DetailDto, workspaceKey: string) => {
  const wt = detail.setups.flatMap((s) => s.worktrees).find((w) => w.workspaceKey === workspaceKey);
  assert.ok(wt, `缺少 worktree ${workspaceKey}`);
  return wt;
};

describe("R34-M1 IPv4 内嵌 IPv6：入库前 / WHATWG 归一化后 / 成员投影同一结论", () => {
  for (const c of EMBEDDED) {
    it(`${c.literal}：真实 ingest 后远端、key、webUrl 与 PR / Issue 全部按非公网`, async () => {
      const raw = embeddedRemote(c);
      const normalized = new URL(raw);
      // 入库前（Bridge 原始写法）与 WHATWG 归一化后
      assert.equal(isInternalHost(c.literal), true);
      assert.equal(isInternalHost(normalized.hostname), true);
      assert.equal(isNonPublicRemoteUrl(raw), true);
      assert.equal(isNonPublicRemoteUrl(normalized.href), true);
      assert.equal(isInternalWebUrl(raw), true);
      assert.equal(memberSafeWebUrl(raw), null);
      assert.equal(redactInternalHosts(raw), "[内网地址]");
      assert.equal(redactInternalHosts(normalized.href), "[内网地址]");

      // 入库后：ingest 存的是归一化写法，分类不变
      const setup = await setupByRef(refs[c.slug]);
      const stored = storedRemoteUrl(setup.remotesJson);
      assert.equal(stored, normalized.href);
      assert.equal(isNonPublicRemoteUrl(stored), true);
      assert.equal(setup.canonicalKey, canonicalRemoteKey(raw));
      assert.equal(memberSafeRemoteKey(setup.canonicalKey!), `git:内网地址/r34-${c.slug}`);
      const wtRow = await worktreeByKey(refs[`wt-${c.slug}`]);
      const storedPr = JSON.parse(wtRow.linkedPrJson!) as LinkDto;
      const storedIssue = JSON.parse(wtRow.linkedIssueJson!) as LinkDto;
      assert.equal(storedPr.url, new URL(embeddedPrUrl(c)).href);
      assert.equal(storedIssue.url, new URL(embeddedIssueUrl(c)).href);
      assert.equal(isInternalWebUrl(storedPr.url), true);
      assert.equal(isInternalWebUrl(storedIssue.url), true);

      // 成员列表 / 详情投影
      const row = (await memberList()).find((p) => p.id === ids[`logical-${c.slug}`]);
      assert.ok(row, `成员列表缺少 ${c.slug} 逻辑项目`);
      assert.equal(row.projectKey, `git:内网地址/r34-${c.slug}`);
      assert.equal(row.primaryRemoteKey, `git:内网地址/r34-${c.slug}`);
      assert.deepEqual(row.remoteKeys, [`git:内网地址/r34-${c.slug}`]);
      assert.equal(row.webUrl, null);
      const detail = await memberDetail(ids[`logical-${c.slug}`]);
      assert.equal(detail.projectKey, `git:内网地址/r34-${c.slug}`);
      assert.equal(detail.primaryRemoteKey, `git:内网地址/r34-${c.slug}`);
      assert.equal(detail.webUrl, null);
      assert.equal(detail.setups.length, 1);
      assert.equal(detail.setups[0].pushRemoteKey, `git:内网地址/r34-${c.slug}`);
      assert.deepEqual(detail.setups[0].remotes, [{ name: "origin", url: null }]);
      const wt = worktreeOf(detail, refs[`wt-${c.slug}`]);
      assert.deepEqual(wt.linkedPr, { number: 9, url: null, title: "fix [内网地址] on 内网地址" });
      assert.deepEqual(wt.linkedIssue, { number: 4, url: null, title: "issue [内网地址] down" });
      assertNoNeedles([row, detail], [...c.needles, OWNER_PATH], `成员 ${c.slug} 投影`);

      // 所有者投影保留原始 key 与归一化远端
      const owner = await ownerDetail(ids[`logical-${c.slug}`]);
      assert.equal(owner.projectKey, setup.canonicalKey);
      assert.equal(owner.webUrl, parseGitRemote("origin", raw).webUrl);
      assert.deepEqual(owner.setups[0].remotes, [{ name: "origin", url: stored }]);
    });
  }

  it("2001:db8::10.0.0.1（文档前缀 + 点分尾段）：三处都按公网，成员投影原样保留", async () => {
    const normalized = new URL(DOC_REMOTE);
    assert.equal(normalized.hostname, "[2001:db8::a00:1]");
    assert.equal(isInternalHost("2001:db8::10.0.0.1"), false);
    assert.equal(isInternalHost(normalized.hostname), false);
    assert.equal(isNonPublicRemoteUrl(DOC_REMOTE), false);
    assert.equal(isNonPublicRemoteUrl(normalized.href), false);
    assert.equal(redactInternalHosts(DOC_REMOTE), DOC_REMOTE);
    assert.equal(redactInternalHosts(normalized.href), normalized.href);

    const setup = await setupByRef(refs.doc);
    const stored = storedRemoteUrl(setup.remotesJson);
    assert.equal(stored, normalized.href);
    const key = "git:[2001:db8::a00:1]/org-r34/r34-doc";
    assert.equal(setup.canonicalKey, key);
    assert.equal(memberSafeRemoteKey(key), key);
    const webUrl = "http://[2001:db8::a00:1]/org-r34/r34-doc";

    const row = (await memberList()).find((p) => p.id === ids["logical-doc"]);
    assert.ok(row, "成员列表缺少 doc 逻辑项目");
    assert.equal(row.projectKey, key);
    assert.equal(row.primaryRemoteKey, key);
    assert.equal(row.webUrl, webUrl);
    const detail = await memberDetail(ids["logical-doc"]);
    assert.equal(detail.projectKey, key);
    assert.equal(detail.webUrl, webUrl);
    assert.equal(detail.setups[0].pushRemoteKey, key);
    assert.deepEqual(detail.setups[0].remotes, [{ name: "origin", url: stored }]);
    assert.deepEqual(worktreeOf(detail, refs.wtDoc).linkedPr, { number: 3, url: new URL(DOC_PR_URL).href, title: `see ${DOC_PR_URL}` });
    assert.deepEqual(worktreeOf(await ownerDetail(ids["logical-doc"]), refs.wtDoc).linkedPr, worktreeOf(detail, refs.wtDoc).linkedPr);
  });

  it("纯函数：classify(raw) === classify(new URL(raw).hostname)，任何写法同一结论", () => {
    const literals = [
      "::ffff:10.0.0.1", "::ffff:8.8.8.8", "::ffff:0:10.0.0.1", "::ffff:0:8.8.8.8", "::10.0.0.1", "::8.8.8.8",
      "64:ff9b::10.0.0.1", "64:ff9b::8.8.8.8", "64:ff9b:1:a00:0:100::", "64:ff9b:1::10.0.0.1", "64:ff9b:2::10.0.0.1",
      "2002:a00:1::", "2002:0a00:0001::", "2002:808:808::", "2001:0:a00:1::1", "2001::f5ff:fffe", "2001:0:808:808::f7f7:f7f7",
      "2001:db8::5efe:10.0.0.1", "2001:db8::200:5efe:192.168.0.1", "2001:db8::5efe:8.8.8.8",
      "2001:db8::10.0.0.1", "2001:db8::192.168.1.1", "2001:db8:0:0:0:0:10.0.0.1", "2606:4700::10.0.0.1", "3fff::127.0.0.1",
      "fe80::1", "FE80::1", "fd00::10.0.0.1", "::1", "::", "0:0:0:0:0:0:0:1", "2606:4700::1111", "2001:DB8::1",
    ];
    for (const literal of literals) {
      const normalized = new URL(`http://[${literal}]/x`).hostname;
      assert.equal(isInternalHost(literal), isInternalHost(normalized), `${literal} 与 ${normalized} 主机分类不一致`);
      assert.equal(isInternalHost(`[${literal}]`), isInternalHost(literal), `${literal} 带方括号分类不一致`);
      for (const scheme of ["http", "https", "ssh", "git"]) {
        const raw = `${scheme}://[${literal}]/team/repo.git`;
        assert.equal(isNonPublicRemoteUrl(raw), isInternalHost(literal), `${raw} 远端分类`);
        assert.equal(isNonPublicRemoteUrl(new URL(raw).href), isInternalHost(literal), `${raw} 归一化后远端分类`);
        assert.equal(redactInternalHosts(raw) !== raw, isInternalHost(literal), `${raw} 文本脱敏`);
        assert.equal(redactInternalHosts(new URL(raw).href) !== new URL(raw).href, isInternalHost(literal), `${raw} 归一化后文本脱敏`);
      }
      assert.equal(isNonPublicRemoteUrl(`git@[${literal}]:team/repo.git`), isInternalHost(literal), `${literal} SCP 远端分类`);
      assert.equal(memberSafeWebUrl(`http://[${literal}]/team/repo`) === null, isInternalHost(literal), `${literal} webUrl 投影`);
      assert.equal(memberSafeRemoteKey(`git:[${literal}]/team/repo`) !== `git:[${literal}]/team/repo`, isInternalHost(literal), `${literal} key 投影`);
      assert.equal(memberSafeRemoteKey(`git:${normalized}/team/repo`) !== `git:${normalized}/team/repo`, isInternalHost(literal), `${literal} 归一化 key 投影`);
      if (literal !== "::") {
        assert.equal(redactInternalHosts(literal) !== literal, isInternalHost(literal), `${literal} 裸字面量文本脱敏`);
        assert.equal(redactInternalHosts(`[${literal}]`) !== `[${literal}]`, isInternalHost(literal), `[${literal}] 文本脱敏`);
      }
    }
    for (const host of ["::ffff:10.0.0.1", "64:ff9b::10.0.0.1", "64:ff9b:1:a00:0:100::", "2002:a00:1::", "2001:db8::5efe:10.0.0.1", "2001:0:a00:1::1", "::ffff:0:10.0.0.1", "::10.0.0.1"]) {
      assert.equal(isInternalHost(host), true, `${host} 应判内网`);
    }
    for (const host of ["2001:db8::10.0.0.1", "2001:db8::a00:1", "2606:4700::10.0.0.1", "2001:db8::192.168.1.1", "::ffff:8.8.8.8", "2001:db8::5efe:8.8.8.8"]) {
      assert.equal(isInternalHost(host), false, `${host} 应判公网`);
    }
  });

  it("纯函数：随机 IPv6 / IPv4 写法与 Node WHATWG 解析器逐一对照（合法性一致、归一化前后分类一致、解析失败 fail-closed）", () => {
    let seed = 20261213;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const pick = <T,>(xs: readonly T[]) => xs[rnd(xs.length)];
    const hextets = ["0", "1", "a00", "0a00", "ffff", "64", "ff9b", "5efe", "200", "2001", "2002", "db8", "fe80", "fc00", "c0a8", "101", "808", "100", "FFFF", "7f00", "0000", "12345", "g"];
    const quads = ["10.0.0.1", "8.8.8.8", "192.168.1.1", "127.0.0.1", "1.2.3.4", "010.0.0.1", "1.2.3", "256.1.1.1", "0.0.0.0", "100.64.0.1", "172.16.0.1", "198.18.0.1"];
    let valid = 0;
    for (let i = 0; i < 20000; i += 1) {
      const parts = Array.from({ length: rnd(9) }, () => pick(hextets));
      let raw = parts.join(":");
      const mode = rnd(6);
      if (mode === 0) raw = `::${raw}`;
      else if (mode === 1) raw = `${raw}::`;
      else if (mode === 2 && parts.length > 1) {
        const k = 1 + rnd(parts.length - 1);
        raw = `${parts.slice(0, k).join(":")}::${parts.slice(k).join(":")}`;
      }
      if (rnd(3) === 0) raw = raw.endsWith(":") || raw === "" ? `${raw}${pick(quads)}` : `${raw}:${pick(quads)}`;
      if (!raw.includes(":")) continue;
      let normalized: string | null = null;
      try {
        normalized = new URL(`http://[${raw}]/`).hostname;
      } catch {
        normalized = null;
      }
      if (normalized === null) {
        assert.equal(isInternalHost(raw), true, `${raw} 解析失败应 fail-closed`);
        assert.equal(isNonPublicRemoteUrl(`http://[${raw}]/a/b`), true, `${raw} 远端应 fail-closed`);
        continue;
      }
      valid += 1;
      assert.equal(isInternalHost(raw), isInternalHost(normalized), `${raw} 与 ${normalized} 分类不一致`);
      assert.equal(isNonPublicRemoteUrl(`http://[${raw}]/a/b`), isInternalHost(normalized), `${raw} 远端分类不一致`);
      if (/[0-9a-f]/i.test(raw)) assert.equal(redactInternalHosts(raw) !== raw, isInternalHost(normalized), `${raw} 文本脱敏不一致`);
    }
    assert.ok(valid > 2000, `合法 IPv6 样本过少：${valid}`);

    const v4Parts = ["0", "1", "10", "010", "0x0a", "0xA", "127", "255", "256", "08", "192", "168", "0x", "00", "1e3", "4294967295", "65536", "16777216", "0177", "a"];
    let validV4 = 0;
    for (let i = 0; i < 10000; i += 1) {
      let raw = Array.from({ length: 1 + rnd(5) }, () => pick(v4Parts)).join(".");
      if (rnd(8) === 0) raw += ".";
      let normalized: string | null = null;
      try {
        normalized = new URL(`http://${raw}/`).hostname;
      } catch {
        normalized = null;
      }
      if (normalized === null) {
        assert.equal(isInternalHost(raw), true, `${raw} 解析失败应 fail-closed`);
        continue;
      }
      validV4 += 1;
      assert.equal(isInternalHost(raw), isInternalHost(normalized), `${raw} 与 ${normalized} 分类不一致`);
      assert.equal(isNonPublicRemoteUrl(`http://${raw}/a/b`), isInternalHost(normalized), `${raw} 远端分类不一致`);
    }
    assert.ok(validV4 > 1000, `合法 IPv4 样本过少：${validV4}`);
    // 010.0.0.1 按 WHATWG 是 8.0.0.1：主机、URL、SCP、key 与文本同一结论
    assert.equal(new URL("http://010.0.0.1/a/b").hostname, "8.0.0.1");
    for (const [actual, label] of [
      [isInternalHost("010.0.0.1"), "host"],
      [isNonPublicRemoteUrl("http://010.0.0.1/a/b"), "url"],
      [isNonPublicRemoteUrl("git@010.0.0.1:a/b.git"), "scp"],
      [memberSafeWebUrl("https://010.0.0.1/a/b") === null, "webUrl"],
      [memberSafeRemoteKey("git:010.0.0.1/a/b") !== "git:010.0.0.1/a/b", "key"],
      [redactInternalHosts("010.0.0.1") !== "010.0.0.1", "text"],
    ] as const) {
      assert.equal(actual, false, `010.0.0.1 ${label}`);
    }
  });
});

describe("R34-M2 带 %zone 的 IPv6：一套语法，整段分类", () => {
  it("成员列表与详情：带 zone 的派生名、别名与检出名一律脱敏 / 丢弃，公网 IPv6 与时间戳保留", async () => {
    const row = (await memberList()).find((p) => p.id === ids["logical-zone"]);
    assert.ok(row, "成员列表缺少 zone 逻辑项目");
    const detail = await memberDetail(ids["logical-zone"]);
    for (const visible of [[row.displayName, ...row.aliases], [detail.displayName, ...detail.aliases]]) {
      for (const entry of visible) assert.equal(ZONE_NEEDLES.some((n) => entry.includes(n)), false, `成员可见名称泄露 ${entry}`);
      assert.equal(visible.includes("2001:db8::1"), true);
      assert.equal(visible.includes("zone 12:34:56"), true);
    }
    assert.deepEqual(
      detail.setups.map((s) => s.displayName).sort(),
      ["2001:db8::1", "zone 12:34:56", "[内网地址]", "[内网地址]", "内网地址", "内网地址"].sort(),
    );
    assert.equal(row.projectKey, "git:内网地址/r34-zone");
    assert.equal(row.primaryRemoteKey, "git:内网地址/r34-zone");
    assert.equal(detail.projectKey, "git:内网地址/r34-zone");
    for (const setup of detail.setups) {
      assert.equal(setup.pushRemoteKey, "git:内网地址/r34-zone");
      assert.deepEqual(setup.remotes, [{ name: "origin", url: null }]);
    }
    assert.deepEqual(worktreeOf(detail, refs.wtZone).linkedPr, {
      number: 5,
      url: null,
      title: "scoped [内网地址] / [内网地址] / 内网地址 / 内网地址 与公网 2001:db8::1",
    });
    assertNoNeedles([row, detail], ZONE_NEEDLES, "成员 zone 投影");
  });

  it("所有者投影：六个原始检出名与带 zone 的 canonical key 原样保留", async () => {
    const detail = await ownerDetail(ids["logical-zone"]);
    const visible = [detail.displayName, ...detail.aliases];
    for (const name of ZONE_NAMES) assert.equal(visible.includes(name), true, `所有者可见名称缺少 ${name}`);
    assert.equal(detail.projectKey, `git:[2001:db8::1%eth0]/${OWNER_PATH}/r34-zone`);
    assert.equal(canonicalRemoteKey(ZONE_REMOTE), detail.projectKey);
  });

  it("纯函数：方括号 / 无括号 / SCP / key / 别名对同一 scoped 地址结论一致，与地址前缀无关", () => {
    const scoped = [
      "2001:db8::1%eth0", "2001:db8::1%25eth0", "2606:4700::1111%eth0", "fe80::1%en0", "fe80::1%25en0", "FE80::1%Eth0",
      "2001:db8::1%eth0.100", "2001:db8::1%br-lan", "2001:db8::1%wlan_0", "2001:db8::1%tun~1", "2001:db8::1%1", "2001:db8::1%25%7Eeth0", "::ffff:8.8.8.8%lo0",
    ];
    for (const literal of scoped) {
      assert.equal(isInternalHost(literal), true, `${literal} 主机`);
      assert.equal(isInternalHost(`[${literal}]`), true, `[${literal}] 主机`);
      assert.equal(isInternalHost(`[${literal}]:22`), true, `[${literal}]:22 主机`);
      assert.equal(redactInternalHosts(literal), "内网地址", `${literal} 无括号文本`);
      assert.equal(redactInternalHosts(`[${literal}]`), "[内网地址]", `[${literal}] 方括号文本`);
      assert.equal(redactInternalHosts(`[${literal}]:22 down`), "[内网地址] down", `[${literal}]:22 文本`);
      assert.equal(redactInternalHosts(`地址${literal} 不通`), "地址内网地址 不通", `${literal} 紧跟中文`);
      assert.equal(redactInternalHosts(`mirror-${literal}`), "mirror-内网地址", `mirror-${literal}`);
      assert.equal(redactInternalHosts(`git@[${literal}]:team/repo.git`), "[内网地址]", `${literal} SCP 文本`);
      assert.equal(remoteUrlHost(`git@[${literal}]:team/repo.git`), literal.toLowerCase(), `${literal} SCP host 保留 zone`);
      assert.equal(isNonPublicRemoteUrl(`git@[${literal}]:team/repo.git`), true, `${literal} SCP 远端`);
      assert.equal(isNonPublicRemoteUrl(`ssh://git@[${literal}]/team/repo.git`), true, `${literal} ssh 远端`);
      assert.equal(redactInternalHosts(`http://[${literal}]/team/repo`), "[内网地址]", `${literal} URL 文本`);
      assert.equal(memberSafeWebUrl(`http://[${literal}]/team/repo`), null, `${literal} webUrl`);
      assert.equal(memberSafeRemoteKey(`git:[${literal}]/team/repo`), "git:内网地址/repo", `${literal} 方括号 key`);
      assert.equal(memberSafeRemoteKey(`git:${literal}/team/repo`), "git:内网地址/repo", `${literal} 无括号 key`);
      const identity = memberSafeProjectIdentity({
        displayName: literal,
        name: `[${literal}]`,
        aliases: [literal, `[${literal}]`, `mirror-${literal}`, "2001:db8::1", "public-name"],
        remoteKeys: [`git:[${literal}]/team/repo`],
        primaryRemoteKey: `git:[${literal}]/team/repo`,
        projectKey: `git:[${literal}]/team/repo`,
      });
      assert.deepEqual(identity, {
        displayName: "内网地址",
        name: "[内网地址]",
        aliases: ["2001:db8::1", "public-name"],
        remoteKeys: ["git:内网地址/repo"],
        primaryRemoteKey: "git:内网地址/repo",
        projectKey: "git:内网地址/repo",
      });
    }
    // zone 语法里的每个合法字符（含 . ）都属于字面量，不按句末标点裁掉（R35）；zone 之后的内容不影响结论
    assert.equal(redactInternalHosts("ping 2001:db8::1%eth0."), "ping 内网地址");
    assert.equal(redactInternalHosts("2001:db8::1%eth0，fe80::1%en0。"), "内网地址，内网地址。");
    assert.equal(redactInternalHosts("2001:db8::1%eth0:foo"), "内网地址:foo");
    // 不带 zone 时仍只看 128 位数值；% 后没有 zone 的不是 scoped 字面量
    for (const unchanged of ["2001:db8::1", "[2001:db8::1]", "[2001:db8::1]:8443", "git@[2001:db8::1]:team/repo.git", "丢包 2001:db8::1% 以上", "12:34:56%eth0", "[12:34:56%eth0]"]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
    }
    assert.equal(memberSafeRemoteKey("git:[2001:db8::1]/team/repo"), "git:[2001:db8::1]/team/repo");
    assert.equal(canonicalRemoteKey("git@[2001:db8::1%eth0]:team/repo.git"), "git:[2001:db8::1%eth0]/team/repo");
    assert.equal(canonicalRemoteKey("git@[fd00::1]:team/repo.git"), "git:[fd00::1]/team/repo");
  });
});

describe("R34-M3 完整 IDNA 域名 token", () => {
  it("成员详情：公开 IDNA 域名的 PR / Issue 链接与标题深等于所有者投影", async () => {
    const member = await memberDetail(ids["logical-pub"]);
    const owner = await ownerDetail(ids["logical-pub"]);
    const wt = worktreeOf(member, refs.wtIdna);
    assert.deepEqual(wt.linkedIssue, { number: 7, url: new URL(IDNA_ISSUE_URL).href, title: IDNA_TITLE });
    assert.deepEqual(wt.linkedPr, { number: 8, url: "https://10.0.0.1.example.com/org/repo/pull/8", title: "见 svc.home.arpa例子.com。" });
    assert.deepEqual(wt.linkedPr, worktreeOf(owner, refs.wtIdna).linkedPr);
    assert.deepEqual(wt.linkedIssue, worktreeOf(owner, refs.wtIdna).linkedIssue);
  });

  it("纯函数：标签内 ASCII 与 Unicode 混排仍是一个 token，公开域名原样保留", () => {
    for (const unchanged of [
      "svc.home.arpa例子.com",
      "svc.home.arpa.例子.com",
      "10.0.0.1.example.com",
      "见 svc.home.arpa例子.com 与 svc.home.arpa.例子.com，以及 10.0.0.1.example.com。",
      "https://svc.home.arpa例子.com/org/repo?tag=lab.home.arpa",
      "git@svc.home.arpa例子.com:org/repo.git",
      "lab.local例子.com",
      "例子lab.internal公司.cn",
      "münchen.home.arpa.example.org",
      "v1.2.3 10.5 秒 3.14 2026.12.13 1.2.3.4.5 172.40.1.1",
      "版本v10.0.0.1",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa", "svc.home.arpa", "nas"]), unchanged, `${unchanged}（已知主机清单）`);
    }
    for (const host of ["svc.home.arpa例子.com", "svc.home.arpa.例子.com", "10.0.0.1.example.com"]) {
      assert.equal(isInternalHost(host), false, `${host} 应判公网`);
      assert.equal(memberSafeWebUrl(`https://${host}/org/repo`), new URL(`https://${host}/org/repo`).href);
      assert.equal(memberSafeRemoteKey(`git:${host}/org/repo`), `git:${host}/org/repo`);
    }
  });

  it("纯函数：独立或以空白 / 标点分隔的内网域名与 IPv4 仍脱敏", () => {
    const redactions: [string, string][] = [
      ["lab.home.arpa", "内网地址"],
      ["10.0.0.1", "内网地址"],
      ["内网：lab.home.arpa", "内网：内网地址"],
      ["内网: lab.home.arpa，地址：10.0.0.1。", "内网: 内网地址，地址：内网地址。"],
      ["见 lab.home.arpa 与 10.0.0.1", "见 内网地址 与 内网地址"],
      ["(lab.home.arpa)", "(内网地址)"],
      ["「lab.home.arpa」、10.0.0.1；", "「内网地址」、内网地址；"],
      ["host=lab.home.arpa:8443,ip=10.0.0.1:22", "host=内网地址,ip=内网地址"],
      ["文件.home.arpa", "内网地址"],
      ["例子.lab.home.arpa", "内网地址"],
      ["地址是10.0.0.1。", "地址是内网地址。"],
      ["mirror-10.0.0.1", "mirror-内网地址"],
      ["见https://lab.home.arpa/x", "见[内网地址]"],
      ["见git@lab.home.arpa:team/repo.git", "见[内网地址]"],
      ["lab.home.arpa-fe80::1", "内网地址-内网地址"],
    ];
    for (const [input, output] of redactions) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
    }
    assert.equal(redactInternalHosts("见https://github.com/a/b?tag=lab.home.arpa"), "见https://github.com/a/b?tag=lab.home.arpa");
    assert.equal(redactKnownHosts("连接 nas 失败，nas：22，nas.example.com 与 nas例子.com", ["nas"]), "连接 内网地址 失败，内网地址：22，nas.example.com 与 nas例子.com");
  });
});

describe("R34-M4 公开 URL 里未配对的闭括号", () => {
  it("成员详情：url 与标题自由文本原样保留，Markdown / 括号里的 URL 停在外部闭括号", async () => {
    // href 是历史行里 Orca 写入的字段，ingest 的 schema 不收；在真实入库的行上补一个，覆盖成员投影对独立 href 的处理
    const wtRow = await worktreeByKey(refs.wtParen);
    const storedPr = JSON.parse(wtRow.linkedPrJson!) as LinkDto;
    assert.deepEqual(storedPr, { number: 1, url: PAREN_URL, title: `see ${PAREN_URL} now` });
    await db.orcaWorktree.update({ where: { id: wtRow.id }, data: { linkedPrJson: JSON.stringify({ ...storedPr, href: PAREN_URL }) } });

    const member = await memberDetail(ids["logical-pub"]);
    const owner = await ownerDetail(ids["logical-pub"]);
    const paren = worktreeOf(member, refs.wtParen);
    assert.deepEqual(paren.linkedPr, { number: 1, url: PAREN_URL, title: `see ${PAREN_URL} now`, href: PAREN_URL });
    assert.deepEqual(paren.linkedIssue, { number: 2, url: PAREN_URL, title: PAREN_URL });
    assert.deepEqual(paren.linkedPr, worktreeOf(owner, refs.wtParen).linkedPr);
    assert.deepEqual(paren.linkedIssue, worktreeOf(owner, refs.wtParen).linkedIssue);

    const markdown = worktreeOf(member, refs.wtMarkdown);
    assert.deepEqual(markdown.linkedPr, { number: 6, url: "https://example.com/p", title: "[link](https://example.com/p) 与 (https://example.com/p) 之外 内网地址" });
    assert.deepEqual(markdown.linkedIssue, { number: 10, url: null, title: "[b]([内网地址]) ([内网地址]) 内网：内网地址 与 内网地址" });
  });

  it("纯函数：无前导定界符时 URL 一直到空白或中文标点，整体交给 WHATWG 解析", () => {
    for (const unchanged of [
      PAREN_URL,
      "https://example.com/org/repo/pull/1?note=ok)&tag=lab.home.arpa",
      `see ${PAREN_URL} now`,
      `见 ${PAREN_URL}，完`,
      "https://example.com/p?a=]&b=}&c=lab.home.arpa",
      "https://example.com/p?q='lab.home.arpa'&r=\"10.0.0.1\"",
      "https://example.com/p?x=<lab.home.arpa>",
      "https://example.com/p#frag)10.0.0.1",
      "https://[2001:db8::1]:8443/org/repo/pull/1?tag[]=lab.home.arpa&x[0]=10.0.0.1)#c",
      "git@github.com:acme/x.git?note=ok)&tag=lab.home.arpa",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa"]), unchanged, `${unchanged}（已知主机清单）`);
    }
    assert.deepEqual(
      stripKnownHostsDeep({ href: PAREN_URL, url: PAREN_URL, title: `see ${PAREN_URL} now`, nested: [{ href: PAREN_URL }] }, ["lab.home.arpa"]),
      { href: PAREN_URL, url: PAREN_URL, title: `see ${PAREN_URL} now`, nested: [{ href: PAREN_URL }] },
    );
    assert.equal(memberSafeWebUrl(PAREN_URL), PAREN_URL);
  });

  it("纯函数：紧邻的开定界符决定配对的闭定界符", () => {
    const cases: [string, string][] = [
      ["[link](https://example.com/p) lab.home.arpa", "[link](https://example.com/p) 内网地址"],
      ["[link](https://example.com/p)lab.home.arpa", "[link](https://example.com/p)内网地址"],
      ["(https://example.com/p) lab.home.arpa", "(https://example.com/p) 内网地址"],
      ["(https://example.com/p)lab.home.arpa", "(https://example.com/p)内网地址"],
      ["(https://en.wikipedia.org/wiki/Foo_(bar))lab.home.arpa", "(https://en.wikipedia.org/wiki/Foo_(bar))内网地址"],
      ["<https://example.com/p>lab.home.arpa", "<https://example.com/p>内网地址"],
      ["\"https://example.com/p\"lab.home.arpa", "\"https://example.com/p\"内网地址"],
      ["'https://example.com/p'lab.home.arpa", "'https://example.com/p'内网地址"],
      ["`https://example.com/p`lab.home.arpa", "`https://example.com/p`内网地址"],
      ["[https://example.com/p?x[]=1]lab.home.arpa", "[https://example.com/p?x[]=1]内网地址"],
      ["[b](https://lab.home.arpa/p)", "[b]([内网地址])"],
      ["(https://lab.home.arpa/p)", "([内网地址])"],
      ["<https://lab.home.arpa/p>", "<[内网地址]>"],
      ["\"https://lab.home.arpa/p\" 与 'https://lab.home.arpa/p'", "\"[内网地址]\" 与 '[内网地址]'"],
      ["[a](https://github.com/y)和[b](https://lab.home.arpa/x)", "[a](https://github.com/y)和[b]([内网地址])"],
      ["(git@lab.home.arpa:team/repo.git)", "([内网地址])"],
      ["https://lab.home.arpa/p?note=ok)&x=1", "[内网地址]"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
    }
    for (const unchanged of ["(https://en.wikipedia.org/wiki/Foo_(bar))", "[PR](https://github.com/a/b/pull/1)。", "(https://example.com/p?note=ok)", "<https://example.com/p?a=1>"]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
    }
  });

  it("病态重复输入保持线性时间", async () => {
    const inputs: ((k: number) => string)[] = [
      (k) => "a:".repeat(2500 * k),
      (k) => "a.".repeat(2500 * k),
      (k) => `${"a-".repeat(2500 * k)}:1::`,
      (k) => "10.0.0.1-".repeat(625 * k),
      (k) => "中a".repeat(2500 * k),
      (k) => `${"中".repeat(5000 * k)}fe80::1%eth0`,
      (k) => `${"a.b-".repeat(1250 * k)}fe80::1`,
      (k) => "x@".repeat(2500 * k),
      (k) => "中https".repeat(1250 * k),
      (k) => `${"(".repeat(3750 * k)}https://a.com/${"(".repeat(3750 * k)}`,
      (k) => `fe80::1%${"a.".repeat(2500 * k)}`,
      (k) => `${"a-1.".repeat(1250 * k)}10.0.0.1`,
    ];
    for (const input of inputs) {
      await assertLinearTime(`redactInternalHosts ${JSON.stringify(input(1).slice(0, 24))}…`, redactInternalHosts, input, 8);
    }
  });
});
