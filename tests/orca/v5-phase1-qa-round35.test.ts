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
  hostToAscii,
  isInternalHost,
  isInternalWebUrl,
  isNonPublicRemoteUrl,
  memberSafeRemoteKey,
  memberSafeWebUrl,
  parseGitRemote,
  redactInternalHosts,
  redactKnownHosts,
  stripKnownHostsDeep,
} from "@/lib/orca/remotes";
import { canonicalRemoteKey } from "@/lib/orca/v3/canonical-remote";
import { parseIpv6Literal } from "@/lib/orca/v3/ip-literal";
import { memberSafeProjectIdentity } from "@/lib/orca/v3/project-identity";
import { syncActorRole } from "./actor-role";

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

const OWNER_PATH = "secret-team-r35";
const PUBLIC_PATH = "org-r35";

/** 裸写的 scoped IPv6 检出名（前三个）与必须原样保留的作用域运算符 / 公网地址（后三个）；同一内网远端，归并成一个逻辑项目。 */
const SCOPE_REMOTE = `http://10.35.0.1/${OWNER_PATH}/r35-scope.git`;
const SCOPE_PR_URL = `http://10.35.0.1/${OWNER_PATH}/r35-scope/pull/5`;
const SCOPE_NAMES = ["::%demo", "2001:db8::1%.", "mirror-::%demo", "a :: b", "std::vector", "2001:db8::1"] as const;
const SCOPE_KEPT = ["a :: b", "std::vector", "2001:db8::1"] as const;
const SCOPE_NEEDLES = ["%demo", "%.", "10.35.0.1", OWNER_PATH];
const SCOPE_TITLE = "scoped ::%demo / 2001:db8::1%. / [::%demo] / mirror-::%demo 与运算符 std::vector、a :: b、Foo::bar() 及公网 2001:db8::1";
const SCOPE_TITLE_REDACTED = "scoped 内网地址 / 内网地址 / [内网地址] / mirror-内网地址 与运算符 std::vector、a :: b、Foo::bar() 及公网 2001:db8::1";

/** 全角 / IDNA 写法：前两个经 IDNA 归一是内网域名，第三个（全角点后面还有公网后缀）是公网域名。 */
const FULLWIDTH_INTERNAL = "lab.home.ａｒｐａ";
const FULLWIDTH_DOT_INTERNAL = "ＬＡＢ．local";
const FULLWIDTH_DOT_PUBLIC = "svc.home.arpa．例子.com";
const FULLWIDTH_PUBLIC_URL = "https://svc.home.arpaｘ.example.com/org/r/pull/1";
const FULLWIDTH_INTERNAL_URL = "https://lab.home.ａｒｐａ/org/r/issues/2";
const IDNA_NEEDLES = ["ａｒｐａ", "ＬＡＢ", "lab.home.arpa"];

/** 公网前缀 NAT64（64:ff9b::/96）与 Teredo（2001::/32）：只看内嵌的 IPv4（Teredo 的服务器地址，以及取反后的客户端地址）。 */
const TRANSLATED = [
  { slug: "nat64-int", literal: "64:ff9b::10.0.0.1", internal: true, needles: ["64:ff9b", "10.0.0.1", "a00:1"] },
  { slug: "nat64-pub", literal: "64:ff9b::1.1.1.1", internal: false, needles: [] },
  { slug: "teredo-server", literal: "2001:0:a00:1::f7f7:f7f7", internal: true, needles: ["2001:0:a00", "2001::a00", "f7f7"] },
  { slug: "teredo-client", literal: "2001:0:808:808::f5ff:fffe", internal: true, needles: ["2001:0:808", "2001::808", "f5ff:fffe"] },
  { slug: "teredo-pub", literal: "2001:0:808:808::f7f7:f7f7", internal: false, needles: [] },
] as const;
type Translated = (typeof TRANSLATED)[number];
const translatedPath = (c: Translated) => `${c.internal ? OWNER_PATH : PUBLIC_PATH}/r35-${c.slug}`;
const translatedRemote = (c: Translated) => `http://[${c.literal}]/${translatedPath(c)}.git`;
const translatedPrUrl = (c: Translated) => `http://[${c.literal}]/${translatedPath(c)}/pull/9`;
const translatedIssueUrl = (c: Translated) => `http://[${c.literal}]:8443/${translatedPath(c)}/issues/4`;

type LinkInput = { number?: number; url?: string; title?: string };
type SetupInput = { ref: string; displayName: string; remotes: { name: string; url: string }[] };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string; linkedPr?: LinkInput; linkedIssue?: LinkInput };

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], worktrees: WorktreeInput[]) {
  const head = "3535353535353535353535353535353535353535";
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
  const role = await db.role.create({ data: { key: `qa-r35-${suffix}`, name: "qa-r35", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r35-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());

  for (const c of TRANSLATED) {
    refs[c.slug] = `r35-${c.slug}-${suffix}`;
    refs[`wt-${c.slug}`] = `wt-r35-${c.slug}-${suffix}`;
  }
  Object.assign(refs, { wtScope: `wt-r35-scope-${suffix}`, wtIdna: `wt-r35-idna-${suffix}`, idnaPlain: `R35Idna_${suffix}` });
  const scopeRefs = SCOPE_NAMES.map((_, index) => `r35-scope${index}-${suffix}`);
  const idnaNames = [FULLWIDTH_INTERNAL, FULLWIDTH_DOT_PUBLIC, FULLWIDTH_DOT_INTERNAL, refs.idnaPlain];
  const idnaRefs = idnaNames.map((_, index) => `r35-idna${index}-${suffix}`);
  const idnaRemote = `https://github.com/acme-r35-${suffix}/r35-idna.git`;
  const node = await db.orcaBridgeNode.create({
    data: { name: `R35ViewerNode_${suffix}`, tokenHash: `qa-r35-v-${suffix}`, tokenPrefix: `oa_qa_r35v_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.viewer },
  });

  // 全部数据经真实 ingest 入库：检出名、远端 URL、PR / Issue 的 url 与 title 都走 Bridge 上报路径
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r35-v-${suffix}`, `R35ViewerInst_${suffix}`, [
    ...scopeRefs.map((ref, index) => ({ ref, displayName: SCOPE_NAMES[index], remotes: [{ name: "origin", url: SCOPE_REMOTE }] })),
    ...idnaRefs.map((ref, index) => ({ ref, displayName: idnaNames[index], remotes: [{ name: "origin", url: idnaRemote }] })),
    ...TRANSLATED.map((c) => ({ ref: refs[c.slug], displayName: `R35_${c.slug}_${suffix}`, remotes: [{ name: "origin", url: translatedRemote(c) }] })),
  ], [
    {
      workspaceKey: refs.wtScope,
      orcaRepoId: scopeRefs[0],
      name: `r35-scope-wt-${suffix}`,
      linkedPr: { number: 5, url: SCOPE_PR_URL, title: SCOPE_TITLE },
      linkedIssue: { number: 6, title: "2001:db8::1%." },
    },
    {
      workspaceKey: refs.wtIdna,
      orcaRepoId: idnaRefs[0],
      name: `r35-idna-wt-${suffix}`,
      linkedPr: { number: 1, url: FULLWIDTH_PUBLIC_URL, title: `fix ${FULLWIDTH_PUBLIC_URL} 与 ${FULLWIDTH_DOT_PUBLIC}` },
      linkedIssue: { number: 2, url: FULLWIDTH_INTERNAL_URL, title: `内网 ${FULLWIDTH_INTERNAL} / ${FULLWIDTH_INTERNAL_URL} / ${FULLWIDTH_DOT_INTERNAL}` },
    },
    ...TRANSLATED.map((c) => ({
      workspaceKey: refs[`wt-${c.slug}`],
      orcaRepoId: refs[c.slug],
      name: `r35-${c.slug}-wt-${suffix}`,
      linkedPr: { number: 9, url: translatedPrUrl(c), title: `fix ${translatedPrUrl(c)} on ${c.literal}` },
      linkedIssue: { number: 4, url: translatedIssueUrl(c), title: `issue [${c.literal}]:8443 down` },
    })),
  ]), new Date());

  const project = await db.project.create({
    data: { code: `QAR35${suffix}`.toUpperCase().slice(0, 20), name: "QA Round35 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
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
  await bind("scope", scopeRefs[0]);
  await bind("idna", idnaRefs[0]);
  for (const c of TRANSLATED) await bind(c.slug, refs[c.slug]);
  for (const setup of await Promise.all(scopeRefs.map(setupByRef))) assert.equal(setup.projectId, ids["logical-scope"], "六个 scope 检出应归并到同一逻辑项目");
  for (const setup of await Promise.all(idnaRefs.map(setupByRef))) assert.equal(setup.projectId, ids["logical-idna"], "四个 idna 检出应归并到同一逻辑项目");
});

after(async () => {
  await db.$disconnect();
});

type ListRow = { id: string; projectKey: string; primaryRemoteKey: string | null; remoteKeys: string[]; displayName: string; aliases: string[]; webUrl: string | null };
type LinkDto = { number?: number | null; url?: string | null; title?: string | null };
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
const memberRow = async (key: string) => {
  const row = (await memberList()).find((p) => p.id === ids[`logical-${key}`]);
  assert.ok(row, `成员列表缺少 ${key} 逻辑项目`);
  return row;
};

describe("R35-M1 裸写的 scoped IPv6（::%demo、2001:db8::1%.）", () => {
  it("成员列表与详情：项目名、别名、检出名与 PR / Issue 标题 0 泄露，作用域运算符与公网地址保留", async () => {
    const row = await memberRow("scope");
    const detail = await memberDetail(ids["logical-scope"]);
    for (const dto of [row, detail]) {
      // 派生名来自 ::%demo 那个检出；带 zone 的别名整条丢弃
      assert.equal(dto.displayName, "内网地址");
      for (const kept of SCOPE_KEPT) assert.equal(dto.aliases.includes(kept), true, `成员别名缺少 ${kept}`);
      for (const entry of dto.aliases) assert.equal(entry.includes("%") || entry.includes("内网地址"), false, `成员别名不应保留 ${entry}`);
      assert.equal(dto.projectKey, "git:内网地址/r35-scope");
      assert.equal(dto.primaryRemoteKey, "git:内网地址/r35-scope");
      assert.equal(dto.webUrl, null);
    }
    assert.deepEqual(
      detail.setups.map((s) => s.displayName).sort(),
      ["内网地址", "内网地址", "mirror-内网地址", ...SCOPE_KEPT].sort(),
    );
    const wt = worktreeOf(detail, refs.wtScope);
    assert.deepEqual(wt.linkedPr, { number: 5, url: null, title: SCOPE_TITLE_REDACTED });
    assert.deepEqual(wt.linkedIssue, { number: 6, url: null, title: "内网地址" });
    assertNoNeedles([row, detail], SCOPE_NEEDLES, "成员 scope 投影");
  });

  it("所有者投影：六个原始检出名与 PR / Issue 标题原样保留", async () => {
    const detail = await ownerDetail(ids["logical-scope"]);
    const visible = [detail.displayName, ...detail.aliases];
    for (const name of SCOPE_NAMES) assert.equal(visible.includes(name), true, `所有者可见名称缺少 ${name}`);
    assert.deepEqual(detail.setups.map((s) => s.displayName).sort(), [...SCOPE_NAMES].sort());
    assert.equal(detail.projectKey, canonicalRemoteKey(SCOPE_REMOTE));
    const wt = worktreeOf(detail, refs.wtScope);
    assert.deepEqual(wt.linkedPr, { number: 5, url: SCOPE_PR_URL, title: SCOPE_TITLE });
    assert.equal(wt.linkedIssue?.title, "2001:db8::1%.");
  });

  it("纯函数：裸写与方括号写法同一结论，zone 的合法字符（含点）绝不被裁掉", () => {
    const scoped = ["::%demo", "2001:db8::1%.", "::%.", "::1%..", "::%eth0.", "2001:db8::1%a.b.", "2606:4700::1111%.", "::%25", "::%25eth0", "::%eth0.100", "::ffff:8.8.8.8%."];
    for (const literal of scoped) {
      assert.deepEqual(parseIpv6Literal(literal)?.scoped, true, `${literal} 应解析为 scoped`);
      assert.equal(isInternalHost(literal), true, `${literal} 主机`);
      assert.equal(isInternalHost(`[${literal}]`), true, `[${literal}] 主机`);
      assert.equal(redactInternalHosts(literal), "内网地址", `${literal} 裸写`);
      assert.equal(redactInternalHosts(`[${literal}]`), "[内网地址]", `[${literal}] 方括号`);
      assert.equal(redactInternalHosts(`ping ${literal} 超时`), "ping 内网地址 超时", `${literal} 句中`);
      assert.equal(redactInternalHosts(`地址${literal}，不通`), "地址内网地址，不通", `${literal} 紧跟中文`);
      assert.equal(redactInternalHosts(`mirror-${literal}`), "mirror-内网地址", `mirror-${literal}`);
      assert.equal(redactInternalHosts(`(${literal})`), "(内网地址)", `(${literal})`);
      assert.equal(redactKnownHosts(literal, ["lab.home.arpa"]), "内网地址", `${literal}（已知主机清单）`);
      assert.equal(memberSafeRemoteKey(`git:${literal}/team/repo`), "git:内网地址/repo", `${literal} key`);
      const identity = memberSafeProjectIdentity({
        displayName: literal,
        name: `mirror-${literal}`,
        aliases: [literal, `[${literal}]`, `mirror-${literal}`, "a :: b", "std::vector", "2001:db8::1", "public-name"],
        remoteKeys: [],
        primaryRemoteKey: null,
        projectKey: "orca-project:r35",
      });
      assert.deepEqual(identity, {
        displayName: "内网地址",
        name: "mirror-内网地址",
        aliases: ["a :: b", "std::vector", "2001:db8::1", "public-name"],
        remoteKeys: [],
        primaryRemoteKey: null,
        projectKey: "orca-project:r35",
      });
    }
    // 没有 zone 时才处理句末标点；% 后面没有合法 zone 字符就不是 scoped 字面量
    const cases: [string, string][] = [
      ["ping 2001:db8::1%eth0.", "ping 内网地址"],
      ["ping fe80::1.", "ping 内网地址."],
      ["地址 fe80::1: 不通", "地址 内网地址: 不通"],
      ["fe80::1:%eth0", "内网地址:%eth0"],
      ["2001:db8::1%eth0:foo", "内网地址:foo"],
      ["::%demo，::%demo。", "内网地址，内网地址。"],
      ["::%demo ::%demo", "内网地址 内网地址"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
    }
    // 既无十六进制位又无 zone 的裸 :: 是作用域运算符；紧跟在标识符之后的 :: 不是地址的开头
    for (const unchanged of [
      "::", "a :: b", ":: ::", "std::vector<int>", "Foo::bar()", "crate::mod::f", "::std::mem::swap", "x::%demo", "Foo::%s",
      "::%", ":: %demo", "2001:db8::1", "2001:db8::1.", "丢包 2001:db8::1% 以上", "12:34:56%eth0", "xs[::2]",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa"]), unchanged, `${unchanged}（已知主机清单）`);
    }
  });
});

describe("R35-M2 全角 / IDNA 域名：裸域名、SCP 主机与 URL authority 同一口径", () => {
  it("成员列表与详情：lab.home.ａｒｐａ 脱敏 / 丢弃，svc.home.arpa．例子.com 与公网全角 URL 原样保留", async () => {
    const row = await memberRow("idna");
    const detail = await memberDetail(ids["logical-idna"]);
    const owner = await ownerDetail(ids["logical-idna"]);
    for (const dto of [row, detail]) {
      // 派生名来自 lab.home.ａｒｐａ 那个检出
      assert.equal(dto.displayName, "内网地址");
      assert.equal(dto.aliases.includes(FULLWIDTH_DOT_PUBLIC), true, "公网全角点域名应保留在别名里");
      assert.equal(dto.aliases.includes(refs.idnaPlain), true);
      for (const entry of dto.aliases) assert.equal(entry.includes("内网地址"), false, `成员别名不应保留 ${entry}`);
      assert.equal(dto.projectKey, `github:acme-r35-${suffix}/r35-idna`);
    }
    assert.deepEqual(
      detail.setups.map((s) => s.displayName).sort(),
      ["内网地址", "内网地址", FULLWIDTH_DOT_PUBLIC, refs.idnaPlain].sort(),
    );
    const wt = worktreeOf(detail, refs.wtIdna);
    // 入库链接是 WHATWG 归一化后的公网地址；标题里的同一 URL 与全角点域名保留原拼写
    assert.deepEqual(wt.linkedPr, {
      number: 1,
      url: "https://svc.home.arpax.example.com/org/r/pull/1",
      title: `fix ${FULLWIDTH_PUBLIC_URL} 与 ${FULLWIDTH_DOT_PUBLIC}`,
    });
    assert.deepEqual(wt.linkedPr, worktreeOf(owner, refs.wtIdna).linkedPr);
    assert.deepEqual(wt.linkedIssue, { number: 2, url: null, title: "内网 内网地址 / [内网地址] / 内网地址" });
    assertNoNeedles([row, detail], IDNA_NEEDLES, "成员 idna 投影");

    // 入库值：公网链接归一化后仍是公网，内网链接归一化成 lab.home.arpa
    const stored = await worktreeByKey(refs.wtIdna);
    assert.equal((JSON.parse(stored.linkedPrJson!) as LinkDto).url, new URL(FULLWIDTH_PUBLIC_URL).href);
    assert.equal((JSON.parse(stored.linkedIssueJson!) as LinkDto).url, "https://lab.home.arpa/org/r/issues/2");
  });

  it("所有者投影：四个原始检出名与标题原样保留", async () => {
    const detail = await ownerDetail(ids["logical-idna"]);
    assert.deepEqual(
      detail.setups.map((s) => s.displayName).sort(),
      [FULLWIDTH_INTERNAL, FULLWIDTH_DOT_PUBLIC, FULLWIDTH_DOT_INTERNAL, refs.idnaPlain].sort(),
    );
    assert.equal(worktreeOf(detail, refs.wtIdna).linkedIssue?.title, `内网 ${FULLWIDTH_INTERNAL} / ${FULLWIDTH_INTERNAL_URL} / ${FULLWIDTH_DOT_INTERNAL}`);
  });

  it("纯函数：主机、裸文本、URL、SCP、key 与别名都按 WHATWG / IDNA 的 ASCII 形式分类", () => {
    const hosts: [string, boolean][] = [
      ["lab.home.ａｒｐａ", true],
      ["lab．home．arpa", true],
      ["lab｡home｡arpa", true],
      ["ＬＡＢ．local", true],
      ["ｎａｓ－０１.corp", true],
      ["文件服务器．local", true],
      ["１０.０.０.１", true],
      ["１０．０．０．１", true],
      ["svc.home.arpa．例子.com", false],
      ["svc.home.arpa｡例子.com", false],
      ["svc.home.arpaｘ.example.com", false],
      ["svc.home.arpa－x.example.com", false],
      ["svc.local＿x.example.com", false],
      ["例子．ｃｏｍ", false],
      ["ｇｉｔｈｕｂ．ｃｏｍ", false],
      ["８.８.８.８", false],
    ];
    for (const [host, internal] of hosts) {
      const ascii = new URL(`https://${host}/x`).hostname;
      assert.equal(hostToAscii(host.toLowerCase()), ascii, `${host} 的 ASCII 形式`);
      assert.equal(isInternalHost(ascii), internal, `${ascii} 归一化后分类`);
      assert.equal(isInternalHost(host), internal, `${host} 主机`);
      assert.equal(isInternalHost(`${host}:8443`), internal, `${host}:8443 主机`);
      assert.equal(redactInternalHosts(host), internal ? "内网地址" : host, `${host} 裸文本`);
      assert.equal(redactInternalHosts(`见 ${host}，完`), internal ? "见 内网地址，完" : `见 ${host}，完`, `${host} 句中`);
      assert.equal(redactInternalHosts(`(${host})`), internal ? "(内网地址)" : `(${host})`, `(${host})`);
      for (const scheme of ["http", "https", "ssh", "git"]) {
        const url = `${scheme}://${host}/org/r/pull/1`;
        assert.equal(isNonPublicRemoteUrl(url), internal, `${url} 远端`);
        assert.equal(redactInternalHosts(url), internal ? "[内网地址]" : url, `${url} 文本`);
        assert.equal(redactInternalHosts(`<${url}>`), internal ? "<[内网地址]>" : `<${url}>`, `<${url}> 文本`);
        assert.equal(redactInternalHosts(`fix ${url}，完`), internal ? "fix [内网地址]，完" : `fix ${url}，完`, `${url} 句中`);
      }
      assert.equal(isInternalWebUrl(`https://${host}/org/r`), internal, `${host} webUrl 分类`);
      assert.equal(memberSafeWebUrl(`https://${host}/org/r`), internal ? null : `https://${ascii}/org/r`, `${host} webUrl 投影`);
      assert.equal(isNonPublicRemoteUrl(`git@${host}:org/r.git`), internal, `${host} SCP 远端`);
      assert.equal(redactInternalHosts(`git@${host}:org/r.git`), internal ? "[内网地址]" : `git@${host}:org/r.git`, `${host} SCP 文本`);
      assert.equal(memberSafeRemoteKey(`git:${host}/org/r`), internal ? "git:内网地址/r" : `git:${host}/org/r`, `${host} key`);
      assert.deepEqual(
        memberSafeProjectIdentity({ displayName: host, name: null, aliases: [host, `mirror ${host}`, "public-name"], remoteKeys: [], primaryRemoteKey: null, projectKey: "orca-project:r35" }).aliases,
        internal ? ["public-name"] : [host, `mirror ${host}`, "public-name"],
        `${host} 别名`,
      );
      assert.deepEqual(
        stripKnownHostsDeep({ url: `https://${host}/org/r`, title: `见 https://${host}/org/r 与 ${host}` }, []),
        internal ? { url: null, title: "见 [内网地址] 与 内网地址" } : { url: `https://${host}/org/r`, title: `见 https://${host}/org/r 与 ${host}` },
        `${host} 链接对象`,
      );
    }
  });

  it("纯函数：全角点连接标签，中文句号与其它全角标点仍是正文边界", () => {
    const cases: [string, string][] = [
      ["lab.home.arpa。下一句", "内网地址。下一句"],
      ["lab.home.ａｒｐａ。下一句", "内网地址。下一句"],
      ["https://lab.home.arpa。下一句", "[内网地址]。下一句"],
      ["https://lab.home.ａｒｐａ/x，完", "[内网地址]，完"],
      ["内网：lab.home.ａｒｐａ:8443，完", "内网：内网地址，完"],
      ["lab.home.arpa． 下一句", "内网地址． 下一句"],
      ["lab.home.arpa｡", "内网地址｡"],
      ["https://lab.home.arpa．", "[内网地址]．"],
      ["．lab.home.arpa", "．内网地址"],
      ["lab．home．arpa-fe80::1", "内网地址-内网地址"],
      ["mirror－fe80::1", "mirror－内网地址"],
      ["地址是１０.０.０.１。", "地址是内网地址。"],
      ["mirror-１０.０.０.１", "mirror-内网地址"],
      ["mirror＿１０．０．０．１", "mirror＿内网地址"],
      ["https://user:pw@lab.home.ａｒｐａ:8443/x?y=1", "[内网地址]"],
      ["(https://svc.home.arpaｘ.example.com/a)lab.home.ａｒｐａ", "(https://svc.home.arpaｘ.example.com/a)内网地址"],
      ["[PR](https://lab.home.ａｒｐａ/p) 与 [PR](https://svc.home.arpaｘ.example.com/p)", "[PR]([内网地址]) 与 [PR](https://svc.home.arpaｘ.example.com/p)"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
    }
    for (const unchanged of [
      FULLWIDTH_DOT_PUBLIC,
      FULLWIDTH_PUBLIC_URL,
      `fix ${FULLWIDTH_PUBLIC_URL} 与 ${FULLWIDTH_DOT_PUBLIC}`,
      `见 ${FULLWIDTH_PUBLIC_URL}，完`,
      `见 ${FULLWIDTH_PUBLIC_URL}。`,
      `<${FULLWIDTH_PUBLIC_URL}>`,
      "https://example.com．",
      "https://svc.home.arpaｘ.example.com/org/r/pull/1?tag=lab.home.arpa",
      "https://ｅxample.com/ｐath",
      "ssh://git@svc.home.arpaｘ.example.com/org/r.git",
      "git@svc.home.arpa．例子.com:org/r.git",
      "lab.home.arpa｡例子.com",
      "１０.５ 秒",
      "版本１.２",
      "ｖ１.２.３",
      "８.８.８.８",
      "文档．docx",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa", "svc.home.arpa", "nas"]), unchanged, `${unchanged}（已知主机清单）`);
    }
  });

  it("纯函数：已知主机清单按 IDNA ASCII 形式比对", () => {
    const punycode = new URL("https://文件服务器/").hostname;
    assert.match(punycode, /^xn--/);
    // 远端经 URL 归一化成 punycode / 百分号编码，正文写的是 Unicode；反过来也一样
    assert.equal(redactKnownHosts("连接 文件服务器 失败", [punycode]), "连接 内网地址 失败");
    assert.equal(redactKnownHosts("连接 文件服务器 失败", [new URL("ssh://文件服务器/a/b").hostname.toLowerCase()]), "连接 内网地址 失败");
    assert.equal(redactKnownHosts(`连接 ${punycode} 失败`, ["文件服务器"]), "连接 内网地址 失败");
    assert.equal(redactKnownHosts("ｎａｓ 与 nas 与 nasa、ｎａｓａ", ["nas"]), "内网地址 与 内网地址 与 nasa、ｎａｓａ");
    assert.equal(redactKnownHosts("连接 文件服务器２ 失败", [punycode]), "连接 文件服务器２ 失败");
  });
});

describe("R35-m2 公网前缀 NAT64 / Teredo：真实 ingest 后按内嵌 IPv4 分类", () => {
  for (const c of TRANSLATED) {
    it(`${c.literal}：${c.internal ? "内嵌内网 IPv4，成员投影全部脱敏" : "内嵌公网 IPv4，成员投影与所有者一致"}`, async () => {
      const raw = translatedRemote(c);
      const normalized = new URL(raw);
      // 入库前（Bridge 原始写法）与 WHATWG 归一化后同一结论
      assert.equal(isInternalHost(c.literal), c.internal);
      assert.equal(isInternalHost(normalized.hostname), c.internal);
      assert.equal(isNonPublicRemoteUrl(raw), c.internal);
      assert.equal(isNonPublicRemoteUrl(normalized.href), c.internal);
      assert.equal(isInternalWebUrl(raw), c.internal);
      assert.equal(redactInternalHosts(raw), c.internal ? "[内网地址]" : raw);
      assert.equal(redactInternalHosts(normalized.href), c.internal ? "[内网地址]" : normalized.href);
      assert.equal(redactInternalHosts(c.literal), c.internal ? "内网地址" : c.literal);

      // 入库后：ingest 存的是归一化写法，分类不变
      const setup = await setupByRef(refs[c.slug]);
      const stored = storedRemoteUrl(setup.remotesJson);
      assert.equal(stored, normalized.href);
      assert.equal(isNonPublicRemoteUrl(stored), c.internal);
      assert.equal(setup.canonicalKey, canonicalRemoteKey(raw));
      const wtRow = await worktreeByKey(refs[`wt-${c.slug}`]);
      const storedPr = JSON.parse(wtRow.linkedPrJson!) as LinkDto;
      const storedIssue = JSON.parse(wtRow.linkedIssueJson!) as LinkDto;
      assert.equal(storedPr.url, new URL(translatedPrUrl(c)).href);
      assert.equal(storedIssue.url, new URL(translatedIssueUrl(c)).href);
      assert.equal(isInternalWebUrl(storedPr.url), c.internal);
      assert.equal(isInternalWebUrl(storedIssue.url), c.internal);

      const row = await memberRow(c.slug);
      const detail = await memberDetail(ids[`logical-${c.slug}`]);
      const owner = await ownerDetail(ids[`logical-${c.slug}`]);
      const wt = worktreeOf(detail, refs[`wt-${c.slug}`]);
      assert.equal(detail.setups.length, 1);
      assert.equal(owner.projectKey, setup.canonicalKey);
      assert.equal(owner.webUrl, parseGitRemote("origin", raw).webUrl);
      assert.deepEqual(owner.setups[0].remotes, [{ name: "origin", url: stored }]);

      if (c.internal) {
        const safeKey = `git:内网地址/r35-${c.slug}`;
        assert.equal(memberSafeRemoteKey(setup.canonicalKey!), safeKey);
        assert.equal(row.projectKey, safeKey);
        assert.equal(row.primaryRemoteKey, safeKey);
        assert.deepEqual(row.remoteKeys, [safeKey]);
        assert.equal(row.webUrl, null);
        assert.equal(detail.projectKey, safeKey);
        assert.equal(detail.primaryRemoteKey, safeKey);
        assert.equal(detail.webUrl, null);
        assert.equal(detail.setups[0].pushRemoteKey, safeKey);
        assert.deepEqual(detail.setups[0].remotes, [{ name: "origin", url: null }]);
        assert.deepEqual(wt.linkedPr, { number: 9, url: null, title: "fix [内网地址] on 内网地址" });
        assert.deepEqual(wt.linkedIssue, { number: 4, url: null, title: "issue [内网地址] down" });
        assertNoNeedles([row, detail], [...c.needles, OWNER_PATH], `成员 ${c.slug} 投影`);
      } else {
        const key = `git:${normalized.hostname}/${translatedPath(c)}`;
        assert.equal(setup.canonicalKey, key);
        assert.equal(memberSafeRemoteKey(key), key);
        assert.equal(row.projectKey, key);
        assert.equal(row.primaryRemoteKey, key);
        assert.deepEqual(row.remoteKeys, [key]);
        assert.equal(row.webUrl, owner.webUrl);
        assert.equal(detail.projectKey, key);
        assert.equal(detail.webUrl, owner.webUrl);
        assert.equal(detail.setups[0].pushRemoteKey, key);
        assert.deepEqual(detail.setups[0].remotes, [{ name: "origin", url: stored }]);
        assert.deepEqual(wt.linkedPr, { number: 9, url: new URL(translatedPrUrl(c)).href, title: `fix ${translatedPrUrl(c)} on ${c.literal}` });
        assert.deepEqual(wt.linkedIssue, { number: 4, url: new URL(translatedIssueUrl(c)).href, title: `issue [${c.literal}]:8443 down` });
        assert.deepEqual(wt.linkedPr, worktreeOf(owner, refs[`wt-${c.slug}`]).linkedPr);
        assert.deepEqual(wt.linkedIssue, worktreeOf(owner, refs[`wt-${c.slug}`]).linkedIssue);
      }
    });
  }
});

describe("R35-m1 URL / SCP token 的结尾按位置向前扫描，线性时间", () => {
  /** 多次取最快一次，排除 GC 与调度抖动。 */
  const fastest = (input: string, expected: string) => {
    let best = Infinity;
    for (let i = 0; i < 5; i += 1) {
      const started = performance.now();
      const output = redactInternalHosts(input);
      best = Math.min(best, performance.now() - started);
      assert.equal(output === expected, true, "输出与预期不符");
    }
    return best;
  };
  const repeat = (count: number, unit: (index: number) => string) => Array.from({ length: count }, (_, index) => unit(index)).join("");

  it("8,000 个连续相邻的尖括号 URL：远低于 100ms，且规模翻两番耗时不呈平方增长", () => {
    const unit = (index: number) => `<https://example.com/${index}>`;
    redactInternalHosts(repeat(200, unit));
    const small = repeat(8000, unit);
    const large = repeat(32000, unit);
    const smallMs = fastest(small, small);
    const largeMs = fastest(large, large);
    assert.ok(smallMs < 100, `8,000 个 URL 耗时 ${smallMs.toFixed(1)}ms`);
    // 线性应约为 4 倍；平方增长是 16 倍
    assert.ok(largeMs < smallMs * 8 + 20, `32,000 个 URL 耗时 ${largeMs.toFixed(1)}ms，8,000 个 ${smallMs.toFixed(1)}ms`);
  });

  it("其它相邻定界符形态与内网 URL 同样线性", () => {
    const shapes: [(index: number) => string, (index: number) => string][] = [
      [(i) => `(https://example.com/${i})`, (i) => `(https://example.com/${i})`],
      [(i) => `"https://example.com/${i}"`, (i) => `"https://example.com/${i}"`],
      [(i) => `[a${i}](https://example.com/p_(${i}))`, (i) => `[a${i}](https://example.com/p_(${i}))`],
      [(i) => `<https://lab.home.arpa/${i}>`, () => "<[内网地址]>"],
      [(i) => `<https://svc.home.arpaｘ.example.com/${i}>`, (i) => `<https://svc.home.arpaｘ.example.com/${i}>`],
      [(i) => `<git@lab.home.arpa:team/r${i}.git>`, () => "<[内网地址]>"],
      [(i) => `<git@github.com:team/r${i}.git>`, (i) => `<git@github.com:team/r${i}.git>`],
    ];
    for (const [unit, expected] of shapes) {
      const ms = fastest(repeat(8000, unit), repeat(8000, expected));
      assert.ok(ms < 200, `${unit(0)} × 8,000 耗时 ${ms.toFixed(1)}ms`);
    }
  });

  it("病态输入：长 authority、未闭合的定界符与 zone 保持线性", () => {
    for (const input of [
      `https://${"ａ．".repeat(20000)}com/x`,
      `https://${"a.".repeat(20000)}`,
      `<https://example.com/${"<".repeat(40000)}`,
      `(https://example.com/${"()".repeat(20000)}`,
      `${"<".repeat(20000)}https://example.com/${">".repeat(20000)}`,
      "ａ．".repeat(20000),
      `${"ａ．".repeat(20000)}local`,
      `::%${"a.".repeat(20000)}`,
      "::%demo ".repeat(10000),
      "１０.０.０.１－".repeat(5000),
      `git@${"ａ．".repeat(100)}local:${"a/".repeat(20000)}`,
    ]) {
      const started = performance.now();
      redactInternalHosts(input);
      assert.ok(performance.now() - started < 2000, `${input.slice(0, 24)}… 耗时 ${Math.round(performance.now() - started)}ms`);
    }
  });
});
