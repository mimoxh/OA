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
  canonicalHostName,
  isInternalHost,
  isInternalWebUrl,
  isNonPublicRemoteUrl,
  memberSafeRemoteKey,
  memberSafeWebUrl,
  redactInternalHosts,
  redactKnownHosts,
  stripKnownHostsDeep,
} from "@/lib/orca/remotes";
import { collectInternalRemoteHosts, memberSafeProjectIdentity } from "@/lib/orca/v3/project-identity";
import { syncActorRole } from "./actor-role";
import { assertLinearTime } from "../linear-time";

/**
 * R37 的 。（U+3002）规则，下面的断言就是规格：
 * 1. URL authority 里标签与 / ? # : 之间的 。、SCP 主机与 : 之间的 。 是 DNS 根点，与 . ． ｡ 一样属于主机，整个 token 一起分类。
 * 2. 。 分不清是域名点还是中文句号时一律按句号读（fail-closed）。主机后面明确跟着路径 / 端口的 URL 没有歧义，其中一连串 。 都是域名点
 *    （https://svc.home.arpa。例子。com/org/r/pull/1 原样保留）；。 后面是 ASCII 标签再接 . 的多段域名同样没有歧义（https://svc.home.arpa。example.com）。
 *    裸文本里的 svc.home.arpa。例子。com 与「lab.home.arpa。已完成。CI 通过」是同一个形状，没有规则能保留前者而遮蔽后者：
 *    第一个 。 按句号读，成员看到 内网地址。例子。com；没有路径的 https://svc.home.arpa。例子。com 与 https://svc.home.arpa。com 同理。
 *    R36 的十条正文断言（lab.home.arpa。已完成。CI 通过、https://lab.home.arpa。CI 已通过 等）在这里原样重申。
 * 3. 。 之后的前瞻、标签字符与可见拼写的剥离共用一份 IDNA 忽略字符定义，U+034F 这类不属于 \p{Cf} 的忽略字符与 U+00AD 同一结论。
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

/** M1：。 根点。前两个是内网远端 / 链接，第三个是公网 URL。 */
const ROOT_URL = `https://docs.home.arpa。/${OWNER_PATH}/repo/pull/1`;
const ROOT_SCP = "git@docs.home.arpa。:org/repo.git";
const ROOT_PUBLIC_URL = "https://example.com。/path";
const ROOT_PR_TITLE = `fix ${ROOT_URL} 与 ${ROOT_SCP}，公网 ${ROOT_PUBLIC_URL} 不变；见 (${ROOT_URL})。`;
const ROOT_PR_TITLE_REDACTED = `fix [内网地址] 与 [内网地址]，公网 ${ROOT_PUBLIC_URL} 不变；见 ([内网地址])。`;
const ROOT_ISSUE_TITLE = "端口 https://docs.home.arpa。:8443/x、查询 https://docs.home.arpa。?tab=1 与片段 https://docs.home.arpa。#top";
const ROOT_ISSUE_TITLE_REDACTED = "端口 [内网地址]、查询 [内网地址] 与片段 [内网地址]";
const ROOT_NEEDLES = ["docs.home", "arpa", OWNER_PATH, "repo/pull", "org/repo", "8443", "tab=1", "#top"];

/** M2：一连串 。。带路径的 URL 与「。+ 多段 ASCII 域名」没有歧义；裸文本与没有路径的按句号读。 */
const CHAIN_URL = "https://svc.home.arpa。例子。com/org/r/pull/1";
const PATHLESS_URL = "https://svc.home.arpa。example.com";
const CHAIN_BARE = "svc.home.arpa。例子。com";
const CHAIN_BARE_REDACTED = "内网地址。例子。com";
const SENTENCE = "lab.home.arpa。下一句";
const SENTENCE_REDACTED = "内网地址。下一句";
const SENTENCE_CI = "lab.home.arpa。CI 已通过";
const SENTENCE_CI_REDACTED = "内网地址。CI 已通过";
const CHAIN_PR_TITLE = `fix ${CHAIN_URL} 与 ${PATHLESS_URL}；${CHAIN_BARE}，${SENTENCE_CI}；${SENTENCE}`;
const CHAIN_PR_TITLE_REDACTED = `fix ${CHAIN_URL} 与 ${PATHLESS_URL}；${CHAIN_BARE_REDACTED}，${SENTENCE_CI_REDACTED}；${SENTENCE_REDACTED}`;
const CHAIN_ISSUE_TITLE = "部署到 lab.home.arpa。已完成。CI 通过，见 https://lab.home.arpa。CI 已通过";
const CHAIN_ISSUE_TITLE_REDACTED = "部署到 内网地址。已完成。CI 通过，见 [内网地址]。CI 已通过";

/** M3：。 之后隔着 IDNA 忽略字符。U+034F 不属于 \p{Cf}，U+00AD 属于；两个归一后都是 docs.example.internal。 */
const CGJ_HOST = "docs.example。\u034Finternal";
const SHY_HOST = "docs.example。\u00ADinternal";
const CGJ_URL = `https://${CGJ_HOST}/${OWNER_PATH}/repo/pull/1`;
const IGNORED_PR_TITLE = `fix ${CGJ_HOST} 与 ${SHY_HOST}，见 ${CGJ_URL} 与 git@${SHY_HOST}:org/r.git`;
const IGNORED_PR_TITLE_REDACTED = "fix 内网地址 与 内网地址，见 [内网地址] 与 [内网地址]";
const IGNORED_NEEDLES = ["docs.example", "internal", "\u034F", "\u00AD", OWNER_PATH, "org/r.git"];

type LinkInput = { number?: number; url?: string; title?: string };
type SetupInput = { ref: string; displayName: string; remotes: { name: string; url: string }[] };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string; linkedPr?: LinkInput; linkedIssue?: LinkInput };

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], worktrees: WorktreeInput[]) {
  const head = "3737373737373737373737373737373737373737";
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

const ROOT_NAMES = () => [ROOT_URL, ROOT_SCP, ROOT_PUBLIC_URL, refs.rootPlain];
const SCP_NAMES = () => [ROOT_SCP, refs.scpPlain];
const CHAIN_NAMES = () => [CHAIN_URL, PATHLESS_URL, CHAIN_BARE, SENTENCE, SENTENCE_CI, refs.chainPlain];
const IGNORED_NAMES = () => [CGJ_HOST, SHY_HOST, refs.ignoredPlain];

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  // 后缀进了检出名与引用：避开本文件要查的片段
  do suffix = Math.random().toString(36).slice(2, 8); while (/docs|lab|arpa|org|repo|internal|8443|tab|top/.test(suffix) || suffix.length < 6);
  const role = await db.role.create({ data: { key: `qa-r37-${suffix}`, name: "qa-r37", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r37-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());

  Object.assign(refs, {
    wtRoot: `wt-r37-a-${suffix}`,
    wtChain: `wt-r37-b-${suffix}`,
    wtIgnored: `wt-r37-c-${suffix}`,
    rootPlain: `R37A_${suffix}`,
    scpPlain: `R37S_${suffix}`,
    chainPlain: `R37B_${suffix}`,
    ignoredPlain: `R37C_${suffix}`,
  });
  // 四个逻辑项目各用一个公网 GitHub 远端：检出名、PR / Issue 的 url 与 title 才是被测内容
  const groups = [
    { key: "root", names: ROOT_NAMES() },
    { key: "scp", names: SCP_NAMES() },
    { key: "chain", names: CHAIN_NAMES() },
    { key: "ignored", names: IGNORED_NAMES() },
  ].map((group) => ({
    ...group,
    setupRefs: group.names.map((_, index) => `r37-${group.key}${index}-${suffix}`),
    remote: `https://github.com/acme-r37-${suffix}/r37-${group.key}.git`,
  }));
  const firstRef = (key: string) => groups.find((group) => group.key === key)!.setupRefs[0];
  const node = await db.orcaBridgeNode.create({
    data: { name: `R37ViewerNode_${suffix}`, tokenHash: `qa-r37-v-${suffix}`, tokenPrefix: `oa_qa_r37v_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.viewer },
  });

  // 全部数据经真实 ingest 入库：检出名、PR / Issue 的 url 与 title 都走 Bridge 上报路径
  await ingestBridgeSyncV3(db, node, inventoryPayload(
    `inst-r37-v-${suffix}`,
    `R37ViewerInst_${suffix}`,
    groups.flatMap((group) => group.setupRefs.map((ref, index) => ({ ref, displayName: group.names[index], remotes: [{ name: "origin", url: group.remote }] }))),
    [
      {
        workspaceKey: refs.wtRoot,
        orcaRepoId: firstRef("root"),
        name: `r37-a-wt-${suffix}`,
        linkedPr: { number: 1, url: ROOT_URL, title: ROOT_PR_TITLE },
        linkedIssue: { number: 2, url: ROOT_PUBLIC_URL, title: ROOT_ISSUE_TITLE },
      },
      {
        workspaceKey: refs.wtChain,
        orcaRepoId: firstRef("chain"),
        name: `r37-b-wt-${suffix}`,
        linkedPr: { number: 3, url: CHAIN_URL, title: CHAIN_PR_TITLE },
        linkedIssue: { number: 4, url: PATHLESS_URL, title: CHAIN_ISSUE_TITLE },
      },
      {
        workspaceKey: refs.wtIgnored,
        orcaRepoId: firstRef("ignored"),
        name: `r37-c-wt-${suffix}`,
        linkedPr: { number: 5, url: CGJ_URL, title: IGNORED_PR_TITLE },
      },
    ],
  ), new Date());

  const project = await db.project.create({
    data: { code: `QAR37${suffix}`.toUpperCase().slice(0, 20), name: "QA Round37 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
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
    assert.deepEqual(sorted(dto.aliases), sorted([...names.slice(1), `r37-${key}`]));
  }
  assert.deepEqual(setupNames(detail), sorted(names));
  return detail;
}

describe("R37-M1 。（U+3002）根点：URL authority 里 / ? # : 之前、SCP 主机的 : 之前，与 . ． ｡ 一样属于主机", () => {
  it("成员列表与详情：项目名、检出名与 PR / Issue 标题里的内网 URL / SCP 远端整条脱敏，路径 0 残留，公网 URL 原样", async () => {
    const row = await rowOf(memberActor(), "root");
    const detail = await detailOf(memberActor(), "root");
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, "[内网地址]");
      // 含内网远端的别名整条丢弃
      assert.deepEqual(sorted(dto.aliases), sorted([ROOT_PUBLIC_URL, refs.rootPlain, "r37-root"]));
    }
    assert.deepEqual(setupNames(detail), sorted(["[内网地址]", "[内网地址]", ROOT_PUBLIC_URL, refs.rootPlain]));
    const wt = worktreeOf(detail, refs.wtRoot);
    assert.deepEqual(wt.linkedPr, { number: 1, url: null, title: ROOT_PR_TITLE_REDACTED });
    // 入库链接是 WHATWG 归一化后的公网地址（主机带根点）
    assert.deepEqual(wt.linkedIssue, { number: 2, url: "https://example.com./path", title: ROOT_ISSUE_TITLE_REDACTED });
    assertNoNeedles([row, detail], ROOT_NEEDLES, "成员 root 投影");
    // 入库值：ingest 把内网链接归一化成带根点的主机，仍判为内网
    const storedUrl = (JSON.parse((await worktreeByKey(refs.wtRoot)).linkedPrJson!) as LinkDto).url;
    assert.equal(storedUrl, `https://docs.home.arpa./${OWNER_PATH}/repo/pull/1`);
    assert.equal(isInternalWebUrl(storedUrl), true);

    // 项目名来自 SCP 远端写法的检出
    const scpRow = await rowOf(memberActor(), "scp");
    const scpDetail = await detailOf(memberActor(), "scp");
    for (const dto of [scpRow, scpDetail]) {
      assert.equal(dto.displayName, "[内网地址]");
      assert.deepEqual(sorted(dto.aliases), sorted([refs.scpPlain, "r37-scp"]));
    }
    assert.deepEqual(setupNames(scpDetail), sorted(["[内网地址]", refs.scpPlain]));
    assertNoNeedles([scpRow, scpDetail], ROOT_NEEDLES, "成员 scp 投影");
  });

  it("所有者投影：检出名、别名与 PR / Issue 标题原样保留", async () => {
    const detail = await assertOwnerRaw("root", ROOT_NAMES());
    const wt = worktreeOf(detail, refs.wtRoot);
    assert.deepEqual(wt.linkedPr, { number: 1, url: `https://docs.home.arpa./${OWNER_PATH}/repo/pull/1`, title: ROOT_PR_TITLE });
    assert.deepEqual(wt.linkedIssue, { number: 2, url: "https://example.com./path", title: ROOT_ISSUE_TITLE });
    await assertOwnerRaw("scp", SCP_NAMES());
  });

  it("纯函数：四种根点写法同一结论，内网整条脱敏、公网原样", () => {
    for (const dot of [".", "\u3002", "\uFF0E", "\uFF61"]) {
      const label = `根点 U+${dot.codePointAt(0)!.toString(16).toUpperCase()}`;
      for (const scheme of ["http", "https", "ssh", "git"]) {
        for (const rest of ["/team/repo/pull/1", "/", ":8443/team/repo", "?tab=1", "#top", ":8443"]) {
          const internal = `${scheme}://docs.home.arpa${dot}${rest}`;
          const mirror = `${scheme}://mirror-10.0.0.1${dot}${rest}`;
          const open = `${scheme}://example.com${dot}${rest}`;
          assert.equal(redactInternalHosts(internal), "[内网地址]", `${label} ${internal}`);
          assert.equal(redactInternalHosts(`见 ${internal} 完`), "见 [内网地址] 完", `${label} ${internal} 句中`);
          assert.equal(redactInternalHosts(`(${internal})`), "([内网地址])", `${label} (${internal})`);
          assert.equal(redactKnownHosts(internal, ["nas"]), "[内网地址]", `${label} ${internal}（已知主机清单）`);
          assert.equal(isNonPublicRemoteUrl(internal), true, `${label} ${internal} 远端`);
          // 主机不是合法的 IPv4 也不是域名：http(s) 解析失败，ssh / git 的 opaque host 按可见拼写分类，结论都是非公网
          assert.equal(redactInternalHosts(mirror), "[内网地址]", `${label} ${mirror}`);
          assert.equal(isNonPublicRemoteUrl(mirror), true, `${label} ${mirror} 远端`);
          assert.equal(redactInternalHosts(open), open, `${label} ${open}`);
          assert.equal(redactInternalHosts(`见 ${open} 完`), `见 ${open} 完`, `${label} ${open} 句中`);
          assert.equal(redactKnownHosts(open, ["nas", "docs.home.arpa"]), open, `${label} ${open}（已知主机清单）`);
          assert.equal(isNonPublicRemoteUrl(open), false, `${label} ${open} 远端`);
        }
      }
      assert.equal(isInternalWebUrl(`https://docs.home.arpa${dot}/team/r`), true, `${label} webUrl 分类`);
      assert.equal(memberSafeWebUrl(`https://docs.home.arpa${dot}/team/r`), null, `${label} webUrl 投影`);
      assert.equal(memberSafeWebUrl(`https://example.com${dot}/team/r`), "https://example.com./team/r", `${label} 公网 webUrl 投影`);
      assert.equal(redactInternalHosts(`git@docs.home.arpa${dot}:org/repo.git`), "[内网地址]", `${label} SCP`);
      assert.equal(redactInternalHosts(`见 git@docs.home.arpa${dot}:org/repo.git 完`), "见 [内网地址] 完", `${label} SCP 句中`);
      assert.equal(redactInternalHosts(`git@mirror-10.0.0.1${dot}:org/repo.git`), "[内网地址]", `${label} SCP 内网 IP 前缀`);
      assert.equal(isNonPublicRemoteUrl(`git@docs.home.arpa${dot}:org/repo.git`), true, `${label} SCP 远端`);
      assert.equal(redactInternalHosts(`git@github.com${dot}:org/repo.git`), `git@github.com${dot}:org/repo.git`, `${label} 公网 SCP`);
      assert.equal(isNonPublicRemoteUrl(`git@github.com${dot}:org/repo.git`), false, `${label} 公网 SCP 远端`);
      assert.equal(canonicalHostName(`docs.home.arpa${dot}`), "docs.home.arpa", `${label} 规范形`);
      assert.equal(isInternalHost(`docs.home.arpa${dot}`), true, `${label} 主机`);
      assert.equal(memberSafeRemoteKey(`git:docs.home.arpa${dot}/org/r`), "git:内网地址/r", `${label} key`);
      assert.deepEqual(collectInternalRemoteHosts([{ remotesJson: JSON.stringify([{ name: "origin", url: `https://nas${dot}/team/r.git` }]) }]), ["nas"], `${label} 已知主机清单`);
      assert.deepEqual(
        stripKnownHostsDeep({ url: `https://docs.home.arpa${dot}/org/r`, title: `见 https://docs.home.arpa${dot}/org/r 与 git@docs.home.arpa${dot}:org/r.git` }, []),
        { url: null, title: "见 [内网地址] 与 [内网地址]" },
        `${label} 链接对象`,
      );
    }
  });

  it("纯函数：。 只有夹在标签与 / ? # : 之间才是根点，句末的 。 仍是句号", () => {
    const cases: [string, string][] = [
      [ROOT_URL, "[内网地址]"],
      [ROOT_SCP, "[内网地址]"],
      [`<${ROOT_URL}>`, "<[内网地址]>"],
      [`[PR](${ROOT_URL}) 完`, "[PR]([内网地址]) 完"],
      [`${ROOT_URL}。下一句`, "[内网地址]。下一句"],
      ["https://user@docs.home.arpa。:8443/x?y=1#z", "[内网地址]"],
      ["https://docs.home.ar\u00ADpa。/team/r", "[内网地址]"],
      // 根点与标签之间隔着 IDNA 忽略字符
      ["https://docs.home.arpa\u00AD。/team/r", "[内网地址]"],
      ["https://docs.home.arpa\u034F。/team/r", "[内网地址]"],
      ["git@docs.home.arpa\u200B。:org/r.git", "[内网地址]"],
      // 后面不是 authority 的结尾：句号，留在 URL 外面
      ["https://docs.home.arpa。", "[内网地址]。"],
      ["https://docs.home.arpa。 下一句", "[内网地址]。 下一句"],
      ["(https://docs.home.arpa。)", "([内网地址]。)"],
      ["<https://docs.home.arpa。>", "<[内网地址]。>"],
      ["https://docs.home.arpa。，完", "[内网地址]。，完"],
      // 根点之后的 : ? 是句末标点时，连同 。 一起留在外面
      ["https://docs.home.arpa。:", "[内网地址]。:"],
      ["https://docs.home.arpa。?", "[内网地址]。?"],
      // 路径之后的 。 是句号
      ["https://docs.home.arpa。/team/r。下一句", "[内网地址]。下一句"],
      // 。 前面不是标签（authority 开头、方括号 IPv6 之后）：不是根点
      ["https://。/team/r", "[内网地址]。/team/r"],
      ["https://[fe80::1]。/team/r", "[内网地址]。/team/r"],
      // SCP：没有路径就不是远端，主机照常脱敏，。 留在原处
      ["git@docs.home.arpa。: 说明", "git@内网地址。: 说明"],
      ["admin@lab.home.arpa。备注:见下", "admin@内网地址。备注:见下"],
      // user@host: 后面没有路径：@ 之前的部分照常按域名 token 脱敏
      ["见 lab.home.arpa@x: 好", "见 内网地址@x: 好"],
      ["lab.home.arpa@host。:", "内网地址@host。:"],
      ["git@x: 好", "git@x: 好"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, JSON.stringify(input));
      assert.equal(redactInternalHosts(output), output, `${JSON.stringify(input)} 幂等`);
      assert.equal(redactKnownHosts(input, ["git.corp"]), output, `${JSON.stringify(input)}（已知主机清单）`);
    }
    for (const unchanged of [
      ROOT_PUBLIC_URL,
      `见 ${ROOT_PUBLIC_URL}。下一句`,
      "https://example.com。",
      "https://example.com。:8443/x?tag=lab.home.arpa",
      "https://example.com。?x=1",
      "https://example.com。#top",
      "ssh://git@example.com。/org/r.git",
      "git@example.com。:org/r.git",
      "(https://example.com。)",
      "见 https://example.com。下一句",
      "结束。/tmp 目录",
      "比例 1。: 2",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa", "docs.home.arpa", "nas"]), unchanged, `${unchanged}（已知主机清单）`);
    }
    // 已知主机带根点：同一台主机
    assert.equal(redactKnownHosts("https://nas。/team/r 与 git@nas。:team/r.git", ["nas"]), "[内网地址] 与 [内网地址]");
  });
});

describe("R37-M2 一连串 。：带路径 / 端口的 URL 没有歧义，裸文本与没有路径的按句号读（fail-closed）", () => {
  it("成员列表与详情：带路径的 URL 与「。+ 多段 ASCII 域名」的 URL 原样；裸的 svc.home.arpa。例子。com 与中文正文按句号脱敏", async () => {
    const row = await rowOf(memberActor(), "chain");
    const detail = await detailOf(memberActor(), "chain");
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, CHAIN_URL);
      // 脱敏会改写的别名整条丢弃：裸的一连串 。 与两句中文正文
      assert.deepEqual(sorted(dto.aliases), sorted([PATHLESS_URL, refs.chainPlain, "r37-chain"]));
    }
    assert.deepEqual(setupNames(detail), sorted([CHAIN_URL, PATHLESS_URL, CHAIN_BARE_REDACTED, SENTENCE_REDACTED, SENTENCE_CI_REDACTED, refs.chainPlain]));
    const owner = await detailOf(viewerActor(), "chain");
    const wt = worktreeOf(detail, refs.wtChain);
    // 入库链接是 WHATWG 归一化后的公网地址；标题里的同一 URL 保留 。 原拼写，没有被截断
    assert.deepEqual(wt.linkedPr, { number: 3, url: new URL(CHAIN_URL).href, title: CHAIN_PR_TITLE_REDACTED });
    assert.equal(wt.linkedPr?.url, worktreeOf(owner, refs.wtChain).linkedPr?.url);
    assert.deepEqual(wt.linkedIssue, { number: 4, url: new URL(PATHLESS_URL).href, title: CHAIN_ISSUE_TITLE_REDACTED });
    assertNoNeedles([row, detail], ["lab.home.arpa"], "成员 chain 投影");
    assert.equal(isInternalWebUrl(new URL(CHAIN_URL).href), false);
    assert.equal(isInternalWebUrl(new URL(PATHLESS_URL).href), false);
  });

  it("所有者投影：检出名、别名与 PR / Issue 标题原样保留", async () => {
    const detail = await assertOwnerRaw("chain", CHAIN_NAMES());
    const wt = worktreeOf(detail, refs.wtChain);
    assert.deepEqual(wt.linkedPr, { number: 3, url: new URL(CHAIN_URL).href, title: CHAIN_PR_TITLE });
    assert.deepEqual(wt.linkedIssue, { number: 4, url: new URL(PATHLESS_URL).href, title: CHAIN_ISSUE_TITLE });
  });

  it("纯函数：主机后面明确跟着路径 / 端口的 URL，其中一连串 。 都是域名点，整条按解析出的 hostname 判定", () => {
    for (const unchanged of [
      CHAIN_URL,
      PATHLESS_URL,
      `fix ${CHAIN_URL} 与 ${PATHLESS_URL}`,
      `见 ${CHAIN_URL}。下一句`,
      `<${CHAIN_URL}>`,
      `[PR](${CHAIN_URL})`,
      "https://svc.home.arpa。例子。com:8443/org/r",
      "https://svc.home.arpa。例子。com:8443",
      "https://svc.home.arpa。例子。公司/org/r",
      "https://svc.home.arpa。例子。公司。中国/org/r",
      "https://svc.home.arpa。例子。example.com/org/r",
      "https://svc.home.arpa。例子．com/org/r",
      "https://svc。home。arpa。例子。com/org/r",
      "http://svc.home.arpa。例子。com/org/r?tag=lab.home.arpa",
      "ssh://git@svc.home.arpa。例子。com/org/r.git",
      "git://svc.home.arpa。例子。com/org/r.git",
      "https://svc.home.arpa。example.com:8443",
      "https://svc.home.arpa。example.com?x=1",
      "https://svc.home.arpa。com/x",
      "https://svc.home.arpa。com:8443",
      "https://svc.home.arpa。com?x=1",
      "https://例子。例子。例子/x",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa", "docs.home.arpa", "nas"]), unchanged, `${unchanged}（已知主机清单）`);
    }
    // 一连串 。 连出的主机整体是内网：整条脱敏
    const cases: [string, string][] = [
      ["https://docs。例子。home。arpa/team/r", "[内网地址]"],
      ["https://例子。文件。local/team/r", "[内网地址]"],
      ["https://例子。文件。local:8443/team/r 完", "[内网地址] 完"],
      ["ssh://git@例子。文件。corp/team/r.git", "[内网地址]"],
      // 连出的 authority 解析不成合法 URL：。 退回句号，URL 在第一个 。 之前结束
      ["https://lab.home.arpa。例子。2/x", "[内网地址]。例子。2/x"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
    }
    assert.equal(isInternalWebUrl(CHAIN_URL), false);
    assert.equal(memberSafeWebUrl(CHAIN_URL), new URL(CHAIN_URL).href);
    assert.equal(isNonPublicRemoteUrl(CHAIN_URL), false);
  });

  it("纯函数：分不清是域名点还是句号的 。 一律按句号读，中文正文里的内网主机不透出", () => {
    const cases: [string, string][] = [
      // 裸文本：。 后面的标签之后又是 。，与「。已完成。CI 通过」同一个形状
      [CHAIN_BARE, CHAIN_BARE_REDACTED],
      ["svc.home.arpa。例子。example.com", "内网地址。例子。example.com"],
      ["svc.home.arpa。com", "内网地址。com"],
      ["lab.home.arpa。已修复。请验证。谢谢", "内网地址。已修复。请验证。谢谢"],
      // 没有路径 / 端口的 URL 同理
      ["https://svc.home.arpa。例子。com", "[内网地址]。例子。com"],
      ["https://svc.home.arpa。例子。example.com", "[内网地址]。例子。example.com"],
      ["https://svc.home.arpa。com", "[内网地址]。com"],
      ["https://lab.home.arpa。已修复。请验证。谢谢", "[内网地址]。已修复。请验证。谢谢"],
      // ? 与 # 不算 URL 的其余部分：「可以吗?」「问题#12」是正文；。/ 开头的下一句同理
      ["见 https://lab.home.arpa。问题#12 已修复", "见 [内网地址]。问题#12 已修复"],
      ["https://lab.home.arpa。可以吗?OK", "[内网地址]。可以吗?OK"],
      ["https://lab.home.arpa。已完成。/etc/hosts 已更新", "[内网地址]。已完成。/etc/hosts 已更新"],
      // R36 的十条正文断言，原样重申
      ["lab.home.arpa。已完成。CI 通过", "内网地址。已完成。CI 通过"],
      ["lab.home.arpa。OK。CI", "内网地址。OK。CI"],
      ["git.corp。example。com", "内网地址。example。com"],
      ["https://lab.home.arpa。CI 已通过", "[内网地址]。CI 已通过"],
      ["https://10.0.0.1。CI", "[内网地址]。CI"],
      ["https://docs。home。arpa。CI", "[内网地址]。CI"],
      // 其余几条正文读法
      [SENTENCE, SENTENCE_REDACTED],
      [SENTENCE_CI, SENTENCE_CI_REDACTED],
      ["部署到 lab.home.arpa。已完成。CI 通过", "部署到 内网地址。已完成。CI 通过"],
      ["见 https://lab.home.arpa。CI 已通过", "见 [内网地址]。CI 已通过"],
      ["https://lab.home.arpa。下一句", "[内网地址]。下一句"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
      assert.equal(redactKnownHosts(input, ["git.corp"]), output, `${input}（已知主机清单）`);
    }
    // 其中四条依赖已知主机清单里的单段主机 nas
    const known: [string, string][] = [
      ["完成。nas。CI", "完成。内网地址。CI"],
      ["nas。OK。CI", "内网地址。OK。CI"],
      ["https://nas。OK。CI 完", "[内网地址]。OK。CI 完"],
      ["见 https://example.com。nas 掉线了", "见 https://example.com。内网地址 掉线了"],
    ];
    for (const [input, output] of known) assert.equal(redactKnownHosts(input, ["nas"]), output, input);
    // 别名：脱敏会改写的整条丢弃
    assert.deepEqual(
      memberSafeProjectIdentity({ displayName: CHAIN_BARE, name: null, aliases: [CHAIN_BARE, CHAIN_URL, PATHLESS_URL, SENTENCE, SENTENCE_CI, "public-name"], remoteKeys: [], primaryRemoteKey: null, projectKey: "orca-project:r37" }),
      { displayName: CHAIN_BARE_REDACTED, name: null, aliases: [CHAIN_URL, PATHLESS_URL, "public-name"], remoteKeys: [], primaryRemoteKey: null, projectKey: "orca-project:r37" },
    );
  });
});

describe("R37-M3 。 之后的前瞻、标签字符与可见拼写的剥离共用一份 IDNA 忽略字符定义", () => {
  it("成员列表与详情：docs.example。\\u034Finternal 与 docs.example。\\u00ADinternal 在项目名、别名、检出名与 PR 标题里 0 泄露", async () => {
    const row = await rowOf(memberActor(), "ignored");
    const detail = await detailOf(memberActor(), "ignored");
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, "内网地址");
      assert.deepEqual(sorted(dto.aliases), sorted([refs.ignoredPlain, "r37-ignored"]));
    }
    assert.deepEqual(setupNames(detail), sorted(["内网地址", "内网地址", refs.ignoredPlain]));
    assert.deepEqual(worktreeOf(detail, refs.wtIgnored).linkedPr, { number: 5, url: null, title: IGNORED_PR_TITLE_REDACTED });
    assertNoNeedles([row, detail], IGNORED_NEEDLES, "成员 ignored 投影");
    // 入库值：WHATWG 忽略 U+034F，链接归一化成 docs.example.internal
    assert.equal((JSON.parse((await worktreeByKey(refs.wtIgnored)).linkedPrJson!) as LinkDto).url, `https://docs.example.internal/${OWNER_PATH}/repo/pull/1`);
  });

  it("所有者投影：检出名、别名与 PR 标题原样保留", async () => {
    const detail = await assertOwnerRaw("ignored", IGNORED_NAMES());
    assert.deepEqual(worktreeOf(detail, refs.wtIgnored).linkedPr, { number: 5, url: `https://docs.example.internal/${OWNER_PATH}/repo/pull/1`, title: IGNORED_PR_TITLE });
  });

  it("纯函数：每一个 IDNA 忽略字符，夹在 。 之后、标签中间或标签末尾，结论都与去掉它之后的拼写相同", () => {
    // 任务点名的非 \p{Cf} 码点，加上本运行时的 WHATWG URL 实际忽略的全部码点
    const listed = [0x00ad, 0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d, 0x200b, 0x2060, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xe0100, 0xe01ef];
    const ignoredByUrl: number[] = [];
    for (let cp = 0x80; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      try {
        if (new URL(`http://a${String.fromCodePoint(cp)}b.com/`).hostname === "ab.com") ignoredByUrl.push(cp);
      } catch {
        // IDNA 不接受的码点
      }
    }
    assert.ok(ignoredByUrl.includes(0x034f) && ignoredByUrl.includes(0x00ad) && ignoredByUrl.includes(0x180f), "WHATWG URL 应忽略 U+034F / U+00AD / U+180F");
    for (const cp of new Set([...listed, ...ignoredByUrl])) {
      const ch = String.fromCodePoint(cp);
      const label = `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
      for (const host of [`docs.example。${ch}internal`, `docs.example.${ch}internal`, `docs.exa${ch}mple.internal`, `docs.example${ch}。internal`, `docs.example.internal${ch}`, `docs。example。${ch}${ch}internal`]) {
        assert.equal(canonicalHostName(host), "docs.example.internal", `${label} ${JSON.stringify(host)} 规范形`);
        assert.equal(isInternalHost(host), true, `${label} ${JSON.stringify(host)} 主机`);
        assert.equal(redactInternalHosts(host), "内网地址", `${label} ${JSON.stringify(host)} 裸文本`);
        assert.equal(redactInternalHosts(`见 ${host}，完`), "见 内网地址，完", `${label} ${JSON.stringify(host)} 句中`);
        assert.equal(redactInternalHosts(`${host}。下一句`), "内网地址。下一句", `${label} ${JSON.stringify(host)} 后接中文句号`);
        assert.equal(redactInternalHosts(`fix https://${host}/team/r/pull/1 完`), "fix [内网地址] 完", `${label} ${JSON.stringify(host)} URL`);
        assert.equal(redactInternalHosts(`ssh://git@${host}/team/r.git`), "[内网地址]", `${label} ${JSON.stringify(host)} ssh URL`);
        assert.equal(redactInternalHosts(`git@${host}:team/r.git`), "[内网地址]", `${label} ${JSON.stringify(host)} SCP`);
        assert.equal(isNonPublicRemoteUrl(`git@${host}:team/r.git`), true, `${label} ${JSON.stringify(host)} SCP 远端`);
        assert.equal(isNonPublicRemoteUrl(`ssh://git@${host}/team/r.git`), true, `${label} ${JSON.stringify(host)} ssh 远端`);
        assert.equal(memberSafeRemoteKey(`git:${host}/team/r`), "git:内网地址/r", `${label} ${JSON.stringify(host)} key`);
        assert.deepEqual(
          memberSafeProjectIdentity({ displayName: host, name: null, aliases: [host, `mirror ${host}`, "public-name"], remoteKeys: [], primaryRemoteKey: null, projectKey: "orca-project:r37" }).aliases,
          ["public-name"],
          `${label} ${JSON.stringify(host)} 别名`,
        );
      }
      // 公网域名不受影响，原拼写保留
      for (const open of [`svc.home.arpa。${ch}example.com`, `exam${ch}ple。${ch}com`]) {
        assert.equal(redactInternalHosts(open), open, `${label} ${JSON.stringify(open)}`);
        assert.equal(redactKnownHosts(open, ["lab.home.arpa", "nas"]), open, `${label} ${JSON.stringify(open)}（已知主机清单）`);
      }
      // URL 只按 WHATWG 的解析结果判定：它忽略的码点不影响公网 URL；它不接受的（U+115F 等）解析失败，与不带 。 的同类 URL 一样整条按内网处理
      const openUrl = `https://svc.home.arpa。${ch}example.com/org/r`;
      assert.equal(redactInternalHosts(`见 ${openUrl} 完`), ignoredByUrl.includes(cp) ? `见 ${openUrl} 完` : "见 [内网地址] 完", `${label} ${JSON.stringify(openUrl)}`);
      assert.equal(redactInternalHosts(`见 https://exam${ch}ple.com/org/r 完`), ignoredByUrl.includes(cp) ? `见 https://exam${ch}ple.com/org/r 完` : "见 [内网地址] 完", `${label} 不带 。 的同类 URL`);
      // 。 后面隔着忽略字符的仍然是中文：句号
      assert.equal(redactInternalHosts(`lab.home.arpa。${ch}下一句`), `内网地址。${ch}下一句`, `${label} 后接中文`);
    }
  });

  it("纯函数：已知主机清单与文本整 token 比对用同一个规范形（canonicalHostName）", () => {
    const hosts = collectInternalRemoteHosts([{ remotesJson: JSON.stringify([{ name: "origin", url: "ssh://git@文件服务器。\u034F/team/r.git" }, { name: "mirror", url: "https://ＮＡＳ．/team/r.git" }]) }]);
    assert.deepEqual(sorted(hosts), sorted([canonicalHostName("文件服务器"), "nas"]));
    for (const [input, output] of [
      ["文件服务器 掉线", "内网地址 掉线"],
      ["文件\u034F服务器。 掉线", "内网地址。 掉线"],
      ["ＮＡＳ 与 nas\u034F、Nas.", "内网地址 与 内网地址、内网地址."],
      ["文件服务器组 与 nasa 不受影响", "文件服务器组 与 nasa 不受影响"],
    ] as const) {
      assert.equal(redactKnownHosts(input, hosts), output, JSON.stringify(input));
    }
  });
});

describe("R37 新增的 。 规则保持线性", () => {
  const RUNS: [string, (input: string) => unknown][] = [["redactInternalHosts", redactInternalHosts], ["redactKnownHosts", (input) => redactKnownHosts(input, ["nas"])]];

  it("病态输入：长串 。 分隔的 authority、长串忽略字符之后的根点与反复出现的 URL", async () => {
    const inputs: ((k: number) => string)[] = [
      (k) => `https://${"例。".repeat(2500 * k)}com/x`,
      (k) => `https://${"例。".repeat(2500 * k)}com`,
      (k) => `https://${"例。".repeat(2500 * k)}`,
      (k) => `https://${"例.例。".repeat(1875 * k)}/x`,
      (k) => `https://x${"。".repeat(5000 * k)}/x`,
      (k) => `https://x${"\u00AD".repeat(5000 * k)}。/x`,
      (k) => `https://x${"\u034F。".repeat(2500 * k)}/x`,
      (k) => "\u034F。".repeat(2500 * k),
      (k) => `x。${"\u034F".repeat(5000 * k)}`,
      (k) => "https://a。例。b/x ".repeat(1000 * k),
      (k) => "https://lab.home.arpa。/x ".repeat(1000 * k),
      (k) => `git@x${"\u00AD".repeat(200)}。:p `.repeat(250 * k),
      (k) => "lab.home.arpa@x: ".repeat(1000 * k),
      (k) => `${"例。".repeat(2500 * k)}https://例。com/x`,
    ];
    for (const input of inputs) {
      for (const [name, run] of RUNS) await assertLinearTime(`${name} ${JSON.stringify(input(1).slice(0, 24))}…`, run, input, 8);
    }
  });
});
