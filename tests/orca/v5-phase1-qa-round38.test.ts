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
import { isInternalWebUrl, isNonPublicRemoteUrl, memberSafeWebUrl, redactInternalHosts, redactKnownHosts } from "@/lib/orca/remotes";
import { memberSafeProjectIdentity } from "@/lib/orca/v3/project-identity";
import { syncActorRole } from "./actor-role";
import { assertLinearTime } from "../linear-time";

/**
 * R38 的 。（U+3002）根点收尾规则，下面的断言就是规格：
 * URL authority 里标签与 / ? # \ : 之间的 。 是 DNS 根点；排在它前面的一连串 。 只在根点之后明确是 URL 的其余部分时沿用这个结论。
 * 后面是 :端口 时与 . ． ｡ 根点相同，一律连接；后面是路径时只在根点收尾的标签整个是 ASCII（含全角写法、- _ 与 IDNA 忽略字符）时连接
 * （com。/org/r、arpa。/team/r）。中文标签收尾的 https://lab.home.arpa。已完成。/etc/hosts 是正文，仍按句号读（fail-closed）；
 * ?、#、\ 与后面没有数字的 : 从不让这串 。 连接。
 */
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

const OWNER_PATH = "example-team";
const LAN_PORT_URL = `https://docs。例子。home。arpa。:8443/${OWNER_PATH}/repo`;
const LAN_PATH_URL = `https://docs。例子。home。arpa。/${OWNER_PATH}/repo`;
const PUB_PORT_URL = "https://svc.home.arpa。例子。com。:8443/org/r";
const PUB_PATH_URL = "https://svc.home.arpa。例子。com。/org/r";
const LAN_PR_TITLE = `fix ${LAN_PORT_URL} 与 ${LAN_PATH_URL}；见 (${LAN_PORT_URL})。`;
const LAN_PR_TITLE_REDACTED = "fix [内网地址] 与 [内网地址]；见 ([内网地址])。";
const LAN_ISSUE_TITLE = `端口 ${LAN_PORT_URL}、路径 ${LAN_PATH_URL}。下一句`;
const LAN_ISSUE_TITLE_REDACTED = "端口 [内网地址]、路径 [内网地址]。下一句";
const LAN_NEEDLES = ["docs。", "例子", "arpa", "8443", OWNER_PATH];
const PUB_PR_TITLE = `fix ${PUB_PORT_URL} 与 ${PUB_PATH_URL}；见 (${PUB_PATH_URL})。`;
const PUB_ISSUE_TITLE = `端口 ${PUB_PORT_URL}、路径 ${PUB_PATH_URL}；lab.home.arpa。已完成。CI 通过`;
const PUB_ISSUE_TITLE_REDACTED = `端口 ${PUB_PORT_URL}、路径 ${PUB_PATH_URL}；内网地址。已完成。CI 通过`;
const PROSE_A = "lab.home.arpa。已完成。CI 通过";
const PROSE_A_REDACTED = "内网地址。已完成。CI 通过";
const PROSE_B = "https://lab.home.arpa。CI 已通过";
const PROSE_B_REDACTED = "[内网地址]。CI 已通过";
// 经真实 ingest 的这一句不用 /etc/hosts：宿主机路径在入库时另有 stripHostPaths 剥离，与本规则无关
const PROSE_C = "https://lab.home.arpa。已完成。/docs/runbook 已更新";
const PROSE_C_REDACTED = "[内网地址]。已完成。/docs/runbook 已更新";
const PROSE_PR_URL = "https://example.com/org/r/pull/5";
const PROSE_PR_TITLE = `部署到 ${PROSE_A}，见 ${PROSE_B}；${PROSE_C}`;
const PROSE_PR_TITLE_REDACTED = `部署到 ${PROSE_A_REDACTED}，见 ${PROSE_B_REDACTED}；${PROSE_C_REDACTED}`;

type LinkInput = { number?: number; url?: string; title?: string };
type SetupInput = { ref: string; displayName: string; remotes: { name: string; url: string }[] };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string; linkedPr?: LinkInput; linkedIssue?: LinkInput };

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], worktrees: WorktreeInput[]) {
  const head = "38".repeat(20);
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

function assertNoNeedles(value: unknown, needles: readonly string[], label: string) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${JSON.stringify(needle)}`);
}

const LAN_NAMES = () => [LAN_PORT_URL, LAN_PATH_URL, refs.lanPlain];
const PUB_NAMES = () => [PUB_PORT_URL, PUB_PATH_URL, refs.pubPlain];
const PROSE_NAMES = () => [PROSE_A, PROSE_B, PROSE_C, refs.prosePlain];

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  // 后缀进了检出名与引用：避开本文件要查的片段
  do suffix = Math.random().toString(36).slice(2, 8); while (/docs|lab|arpa|svc|com|org|team|8443/.test(suffix) || suffix.length < 6);
  const role = await db.role.create({ data: { key: `qa-r38-${suffix}`, name: "qa-r38", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r38-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());

  Object.assign(refs, {
    wtLan: `wt-r38-a-${suffix}`,
    wtPub: `wt-r38-b-${suffix}`,
    wtProse: `wt-r38-c-${suffix}`,
    lanPlain: `R38A_${suffix}`,
    pubPlain: `R38B_${suffix}`,
    prosePlain: `R38C_${suffix}`,
  });
  // 三个逻辑项目各用一个公网 GitHub 远端：检出名、PR / Issue 的 url 与 title 才是被测内容
  const groups = [
    { key: "lan", names: LAN_NAMES() },
    { key: "pub", names: PUB_NAMES() },
    { key: "prose", names: PROSE_NAMES() },
  ].map((group) => ({
    ...group,
    setupRefs: group.names.map((_, index) => `r38-${group.key}${index}-${suffix}`),
    remote: `https://github.com/acme-r38-${suffix}/r38-${group.key}.git`,
  }));
  const firstRef = (key: string) => groups.find((group) => group.key === key)!.setupRefs[0];
  const node = await db.orcaBridgeNode.create({
    data: { name: `R38ViewerNode_${suffix}`, tokenHash: `qa-r38-v-${suffix}`, tokenPrefix: `oa_qa_r38v_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.viewer },
  });

  // 全部数据经真实 ingest 入库：检出名、PR / Issue 的 url 与 title 都走 Bridge 上报路径
  await ingestBridgeSyncV3(db, node, inventoryPayload(
    `inst-r38-v-${suffix}`,
    `R38ViewerInst_${suffix}`,
    groups.flatMap((group) => group.setupRefs.map((ref, index) => ({ ref, displayName: group.names[index], remotes: [{ name: "origin", url: group.remote }] }))),
    [
      {
        workspaceKey: refs.wtLan,
        orcaRepoId: firstRef("lan"),
        name: `r38-a-wt-${suffix}`,
        linkedPr: { number: 1, url: LAN_PORT_URL, title: LAN_PR_TITLE },
        linkedIssue: { number: 2, url: LAN_PATH_URL, title: LAN_ISSUE_TITLE },
      },
      {
        workspaceKey: refs.wtPub,
        orcaRepoId: firstRef("pub"),
        name: `r38-b-wt-${suffix}`,
        linkedPr: { number: 3, url: PUB_PORT_URL, title: PUB_PR_TITLE },
        linkedIssue: { number: 4, url: PUB_PATH_URL, title: PUB_ISSUE_TITLE },
      },
      {
        workspaceKey: refs.wtProse,
        orcaRepoId: firstRef("prose"),
        name: `r38-c-wt-${suffix}`,
        linkedPr: { number: 5, url: PROSE_PR_URL, title: PROSE_PR_TITLE },
      },
    ],
  ), new Date());

  const project = await db.project.create({
    data: { code: `QAR38${suffix}`.toUpperCase().slice(0, 20), name: "QA Round38 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
  });
  let first = true;
  for (const group of groups) {
    const setups = await Promise.all(group.setupRefs.map(setupByRef));
    ids[`logical-${group.key}`] = setups[0].projectId!;
    for (const setup of setups) assert.equal(setup.projectId, setups[0].projectId, `${group.key} 的检出应归并到同一逻辑项目`);
    await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: setups[0].legacyRepoId!, isPrimary: first, targetBranch: "main", orcaProjectRefId: setups[0].projectId!, createdById: ids.viewer },
    });
    first = false;
  }
});

after(async () => {
  await db.$disconnect();
});

type ListRow = { id: string; projectKey: string; displayName: string; aliases: string[] };
type LinkDto = { number?: number | null; url?: string | null; title?: string | null };
type DetailDto = {
  projectKey: string;
  displayName: string;
  aliases: string[];
  setups: { orcaRepoId: string; displayName: string; worktrees: { workspaceKey: string; linkedPr: LinkDto | null; linkedIssue: LinkDto | null }[] }[];
};

const detailOf = async (actor: OrcaActor, key: string) => await getLogicalProject(db, actor, ids[`logical-${key}`]) as unknown as DetailDto;
const rowOf = async (actor: OrcaActor, key: string) => {
  const row = (await listLogicalProjects(db, actor) as unknown as ListRow[]).find((p) => p.id === ids[`logical-${key}`]);
  assert.ok(row, `列表缺少 ${key} 逻辑项目`);
  return row;
};
const worktreeOf = (detail: DetailDto, workspaceKey: string) => {
  const wt = detail.setups.flatMap((s) => s.worktrees).find((w) => w.workspaceKey === workspaceKey);
  assert.ok(wt, `缺少 worktree ${workspaceKey}`);
  return wt;
};
const sorted = (values: readonly string[]) => [...values].sort();
const setupNames = (detail: DetailDto) => sorted(detail.setups.map((s) => s.displayName));

/** 所有者投影：项目名取第一个检出名，其余检出名与仓库短名是别名，检出名原样。 */
async function assertOwnerRaw(key: string, names: readonly string[]) {
  const row = await rowOf(viewerActor(), key);
  const detail = await detailOf(viewerActor(), key);
  for (const dto of [row, detail]) {
    assert.equal(dto.displayName, names[0]);
    assert.deepEqual(sorted(dto.aliases), sorted([...names.slice(1), `r38-${key}`]));
  }
  assert.deepEqual(setupNames(detail), sorted(names));
  return detail;
}

describe("R38 内网 URL：。 根点收尾的一连串 。 连接标签，整条与路径一起脱敏", () => {
  it("成员列表与详情：项目名、检出名与 PR / Issue 标题 0 泄露，内网链接不投影 url", async () => {
    const row = await rowOf(memberActor(), "lan");
    const detail = await detailOf(memberActor(), "lan");
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, "[内网地址]");
      assert.deepEqual(sorted(dto.aliases), sorted([refs.lanPlain, "r38-lan"]));
    }
    assert.deepEqual(setupNames(detail), sorted(["[内网地址]", "[内网地址]", refs.lanPlain]));
    const wt = worktreeOf(detail, refs.wtLan);
    assert.deepEqual(wt.linkedPr, { number: 1, url: null, title: LAN_PR_TITLE_REDACTED });
    assert.deepEqual(wt.linkedIssue, { number: 2, url: null, title: LAN_ISSUE_TITLE_REDACTED });
    assertNoNeedles([row, detail], LAN_NEEDLES, "成员 lan 投影");
    const storedUrl = (JSON.parse((await worktreeByKey(refs.wtLan)).linkedPrJson!) as LinkDto).url;
    assert.equal(storedUrl, new URL(LAN_PORT_URL).href);
    assert.equal(isInternalWebUrl(storedUrl), true);
  });

  it("所有者投影：检出名、别名、链接与标题原样保留", async () => {
    const detail = await assertOwnerRaw("lan", LAN_NAMES());
    const wt = worktreeOf(detail, refs.wtLan);
    assert.deepEqual(wt.linkedPr, { number: 1, url: new URL(LAN_PORT_URL).href, title: LAN_PR_TITLE });
    assert.deepEqual(wt.linkedIssue, { number: 2, url: new URL(LAN_PATH_URL).href, title: LAN_ISSUE_TITLE });
  });
});

describe("R38 公网 URL：ASCII 标签收尾的 。 根点不误伤，正文里的内网片段仍脱敏", () => {
  it("成员列表与详情：公网项目名、别名、链接与标题原样，标题里的 lab.home.arpa 正文按句号规则脱敏", async () => {
    const row = await rowOf(memberActor(), "pub");
    const detail = await detailOf(memberActor(), "pub");
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, PUB_PORT_URL);
      assert.deepEqual(sorted(dto.aliases), sorted([PUB_PATH_URL, refs.pubPlain, "r38-pub"]));
    }
    assert.deepEqual(setupNames(detail), sorted([PUB_PORT_URL, PUB_PATH_URL, refs.pubPlain]));
    const owner = await detailOf(viewerActor(), "pub");
    const wt = worktreeOf(detail, refs.wtPub);
    assert.deepEqual(wt.linkedPr, { number: 3, url: new URL(PUB_PORT_URL).href, title: PUB_PR_TITLE });
    assert.equal(wt.linkedPr?.url, worktreeOf(owner, refs.wtPub).linkedPr?.url);
    assert.deepEqual(wt.linkedIssue, { number: 4, url: new URL(PUB_PATH_URL).href, title: PUB_ISSUE_TITLE_REDACTED });
    assertNoNeedles([row, detail], ["lab.home"], "成员 pub 投影");
    assert.equal(isInternalWebUrl(new URL(PUB_PORT_URL).href), false);
    assert.equal(isInternalWebUrl(new URL(PUB_PATH_URL).href), false);
  });

  it("所有者投影：检出名、别名、链接与标题原样保留", async () => {
    const detail = await assertOwnerRaw("pub", PUB_NAMES());
    const wt = worktreeOf(detail, refs.wtPub);
    assert.deepEqual(wt.linkedPr, { number: 3, url: new URL(PUB_PORT_URL).href, title: PUB_PR_TITLE });
    assert.deepEqual(wt.linkedIssue, { number: 4, url: new URL(PUB_PATH_URL).href, title: PUB_ISSUE_TITLE });
  });
});

describe("R38 中文正文：非 ASCII 标签收尾的 。/ 仍按句号读（fail-closed）", () => {
  it("成员列表与详情：三句正文经真实 ingest 后按 R36 结论脱敏，公网 PR 链接保留", async () => {
    const row = await rowOf(memberActor(), "prose");
    const detail = await detailOf(memberActor(), "prose");
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, PROSE_A_REDACTED);
      assert.deepEqual(sorted(dto.aliases), sorted([refs.prosePlain, "r38-prose"]));
    }
    assert.deepEqual(setupNames(detail), sorted([PROSE_A_REDACTED, PROSE_B_REDACTED, PROSE_C_REDACTED, refs.prosePlain]));
    assert.deepEqual(worktreeOf(detail, refs.wtProse).linkedPr, { number: 5, url: PROSE_PR_URL, title: PROSE_PR_TITLE_REDACTED });
    assertNoNeedles([row, detail], ["lab.home", "arpa"], "成员 prose 投影");
  });

  it("所有者投影：检出名、别名与 PR 标题原样保留", async () => {
    const detail = await assertOwnerRaw("prose", PROSE_NAMES());
    assert.deepEqual(worktreeOf(detail, refs.wtProse).linkedPr, { number: 5, url: PROSE_PR_URL, title: PROSE_PR_TITLE });
  });
});

describe("R38 纯函数：四种根点写法同一结论", () => {
  it("内网整条脱敏、公网原样；? 与 # 不让前面的一连串 。 连接", () => {
    for (const root of [".", "\u3002", "\uFF0E", "\uFF61"]) {
      const label = `根点 U+${root.codePointAt(0)!.toString(16).toUpperCase()}`;
      const internalUrls = [
        `https://docs。例子。home。arpa${root}:8443/${OWNER_PATH}/repo`,
        `https://docs。例子。home。arpa${root}/${OWNER_PATH}/repo`,
        `https://docs。例子。home。arpa${root}:8443`,
      ];
      for (const [index, u] of internalUrls.entries()) {
        assert.equal(redactInternalHosts(u), "[内网地址]", `${label} ${u}`);
        assert.equal(redactKnownHosts(u, ["nas"]), "[内网地址]", `${label} ${u}（已知主机清单）`);
        assert.equal(isInternalWebUrl(u), true, `${label} ${u} webUrl 分类`);
        assert.equal(memberSafeWebUrl(u), null, `${label} ${u} webUrl 投影`);
        assert.equal(isNonPublicRemoteUrl(u), true, `${label} ${u} 远端`);
        if (index < 2) {
          assert.equal(redactInternalHosts(`见 ${u} 完`), "见 [内网地址] 完", `${label} ${u} 句中`);
          assert.equal(redactInternalHosts(`(${u})`), "([内网地址])", `${label} (${u})`);
          assert.equal(redactInternalHosts(`${u}。下一句`), "[内网地址]。下一句", `${label} ${u} 后接句号`);
        }
      }

      const publicUrls = [
        `https://svc.home.arpa。例子。com${root}:8443/org/r`,
        `https://svc.home.arpa。例子。com${root}/org/r`,
        `https://svc.home.arpa。例子。com${root}:8443`,
        `https://svc.home.arpa。例子。公司${root}:8443/org/r`,
        `http://svc.home.arpa。例子。com${root}/org/r?tag=lab.home.arpa`,
        `ssh://git@svc.home.arpa。例子。com${root}/org/r.git`,
      ];
      for (const u of publicUrls) {
        assert.equal(redactInternalHosts(u), u, `${label} ${u}`);
        assert.equal(redactKnownHosts(u, ["lab.home.arpa", "docs.home.arpa", "nas"]), u, `${label} ${u}（已知主机清单）`);
        assert.equal(redactInternalHosts(`见 ${u} 完`), `见 ${u} 完`, `${label} ${u} 句中`);
        assert.equal(redactInternalHosts(`(${u})`), `(${u})`, `${label} (${u})`);
        assert.equal(redactInternalHosts(`<${u}>`), `<${u}>`, `${label} <${u}>`);
        if (u.includes("/org/r")) assert.equal(redactInternalHosts(`${u}。下一句`), `${u}。下一句`, `${label} ${u} 后接句号`);
        assert.equal(isNonPublicRemoteUrl(u), false, `${label} ${u} 远端`);
        if (u.startsWith("https://")) {
          assert.equal(isInternalWebUrl(u), false, `${label} ${u} webUrl 分类`);
          assert.equal(memberSafeWebUrl(u), new URL(u).href, `${label} ${u} webUrl 投影`);
        }
      }

      for (const end of ["?x=1", "#top"]) {
        const input = `https://svc.home.arpa。例子。com${root}${end}`;
        assert.equal(redactInternalHosts(input), `[内网地址]。例子。com${root}${end}`, `${label} ${input}`);
      }
    }
  });

  it("。 根点：ASCII 标签收尾才锚定路径；中文标签收尾与 R36 正文断言仍按句号读", () => {
    const unchanged = [
      "https://svc.home.arpa。例子。ｃｏｍ。/org/r",
      "https://svc.home.arpa。例子。com\u00AD。/org/r",
      "https://svc.home.arpa。例子。com\u034F。:8443/org/r",
      "https://svc。home。arpa。例子。x-1。/org/r",
    ];
    const cases: [string, string][] = [
      ...unchanged.map((input): [string, string] => [input, input]),
      ["https://docs。例子。home。arpa\u00AD。/team/r", "[内网地址]"],
      ["https://例子。文件。local。:8443/team/r 完", "[内网地址] 完"],
      ["https://lab.home.arpa。已完成。/etc/hosts 已更新", "[内网地址]。已完成。/etc/hosts 已更新"],
      ["https://svc.home.arpa。例子。公司。/org/r", "[内网地址]。例子。公司。/org/r"],
      ["https://lab.home.arpa。见README。/etc/hosts", "[内网地址]。见README。/etc/hosts"],
      ["lab.home.arpa。已完成。CI 通过", "内网地址。已完成。CI 通过"],
      ["lab.home.arpa。OK。CI", "内网地址。OK。CI"],
      ["git.corp。example。com", "内网地址。example。com"],
      ["https://lab.home.arpa。CI 已通过", "[内网地址]。CI 已通过"],
      ["https://10.0.0.1。CI", "[内网地址]。CI"],
      ["https://docs。home。arpa。CI", "[内网地址]。CI"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
      assert.equal(redactKnownHosts(input, ["git.corp"]), output, `${input}（已知主机清单）`);
    }
    const known: [string, string][] = [
      ["完成。nas。CI", "完成。内网地址。CI"],
      ["nas。OK。CI", "内网地址。OK。CI"],
      ["https://nas。OK。CI 完", "[内网地址]。OK。CI 完"],
      ["见 https://example.com。nas 掉线了", "见 https://example.com。内网地址 掉线了"],
    ];
    for (const [input, output] of known) assert.equal(redactKnownHosts(input, ["nas"]), output, input);
    assert.deepEqual(
      memberSafeProjectIdentity({ displayName: LAN_PORT_URL, name: null, aliases: [LAN_PORT_URL, LAN_PATH_URL, PUB_PORT_URL, PUB_PATH_URL, PROSE_C, "public-name"], remoteKeys: [], primaryRemoteKey: null, projectKey: "orca-project:r38" }),
      { displayName: "[内网地址]", name: null, aliases: [PUB_PORT_URL, PUB_PATH_URL, "public-name"], remoteKeys: [], primaryRemoteKey: null, projectKey: "orca-project:r38" },
    );
  });
});

describe("R38 新增的 。 根点收尾规则保持线性", () => {
  const RUNS: [string, (input: string) => unknown][] = [["redactInternalHosts", redactInternalHosts], ["redactKnownHosts", (input) => redactKnownHosts(input, ["nas"])]];

  it("病态输入：长标签、长串 。 与反复出现的带根点 URL", async () => {
    const inputs: ((k: number) => string)[] = [
      (k) => `https://x${"a".repeat(5000 * k)}。/x`,
      (k) => `https://例${"a".repeat(5000 * k)}。/x`,
      (k) => `https://${"例a".repeat(2500 * k)}。/x`,
      (k) => `https://${"a。".repeat(2500 * k)}/x`,
      (k) => `https://${"例。".repeat(2500 * k)}com。:8443/x`,
      (k) => `https://${"例。".repeat(2500 * k)}com。/x`,
      (k) => "https://例。com。/x ".repeat(1000 * k),
      (k) => "https://例。com。:8443/x ".repeat(1000 * k),
    ];
    for (const input of inputs) {
      for (const [name, run] of RUNS) await assertLinearTime(`${name} ${JSON.stringify(input(1).slice(0, 24))}…`, run, input, 8);
    }
  });
});
