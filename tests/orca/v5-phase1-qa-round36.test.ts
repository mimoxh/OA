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
import { collectInternalRemoteHosts, memberSafeProjectIdentity } from "@/lib/orca/v3/project-identity";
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

const OWNER_PATH = "example-team";

/** IDNA 的 。（U+3002）与软连字符（U+00AD）写法：前两个归一后是内网域名，中间两个是公网域名，最后一个的 。 是句号。 */
const IDEO_INTERNAL = "docs。home。arpa";
const SOFT_HYPHEN_INTERNAL = "docs.home.ar\u00ADpa";
const IDEO_PUBLIC = "svc.home.arpa。example.com";
const IDEO_PUBLIC_UNICODE = "svc.home.arpa。例子.com";
const SENTENCE = "lab.home.arpa。下一句";
const SENTENCE_REDACTED = "内网地址。下一句";
const IDEO_INTERNAL_URL = `https://docs。home。arpa/${OWNER_PATH}/repo/pull/1`;
const IDEO_PUBLIC_URL = "https://svc.home.arpa。example.com/org/r/pull/1";
const IDEO_PR_TITLE = `fix ${IDEO_INTERNAL_URL} 与 ${IDEO_PUBLIC_URL}；${SENTENCE}`;
const IDEO_PR_TITLE_REDACTED = `fix [内网地址] 与 ${IDEO_PUBLIC_URL}；${SENTENCE_REDACTED}`;
const IDEO_ISSUE_TITLE = `内网 ${IDEO_INTERNAL} / ${SOFT_HYPHEN_INTERNAL} / ${IDEO_INTERNAL_URL}。下一句`;
const IDEO_ISSUE_TITLE_REDACTED = "内网 内网地址 / 内网地址 / [内网地址]。下一句";
const IDEO_NEEDLES = ["docs。", "docs.home", "。home。arpa", "ar\u00ADpa", "lab.home.arpa", OWNER_PATH];

/** 远端主机带 DNS 根点（全角写法）：WHATWG 归一成 nas. ，与正文里的 nas / ｎａｓ 是同一台主机。 */
const ROOT_REMOTE = `https://ｎａｓ．/${OWNER_PATH}/repo.git`;
const ROOT_PR_URL = `https://ｎａｓ．/${OWNER_PATH}/repo/pull/7`;
const ROOT_ISSUE_URL = `https://nas/${OWNER_PATH}/repo/issues/8`;
const ROOT_LEAKING = ["nas", "ｎａｓ", "nas.", "ｎａｓ．", "nas 备份，完成。"] as const;
const ROOT_LEAKING_REDACTED = ["内网地址", "内网地址", "内网地址.", "内网地址．", "内网地址 备份，完成。"] as const;
const ROOT_KEPT = ["nasa", "nas-repo", "nas.example.com"] as const;
const ROOT_PR_TITLE = "修复 nas 与 ｎａｓ 的同步；连接 nas. 超时，ｎａｓ． 也一样！nasa、nas-repo 与 nas.example.com 不受影响（详见 nas）。";
const ROOT_PR_TITLE_REDACTED = "修复 内网地址 与 内网地址 的同步；连接 内网地址. 超时，内网地址． 也一样！nasa、nas-repo 与 nas.example.com 不受影响（详见 内网地址）。";
const ROOT_ISSUE_TITLE = "ｎａｓ． 掉线, 重启 nas; 再看 nas:8443?";
const ROOT_ISSUE_TITLE_REDACTED = "内网地址． 掉线, 重启 内网地址; 再看 内网地址?";

type LinkInput = { number?: number; url?: string; title?: string };
type SetupInput = { ref: string; displayName: string; remotes: { name: string; url: string }[] };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string; linkedPr?: LinkInput; linkedIssue?: LinkInput };

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], worktrees: WorktreeInput[]) {
  const head = "3636363636363636363636363636363636363636";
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
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${JSON.stringify(needle)}`);
}

/** 作为整 token 出现的 nas（任意全角 / 半角写法）；nasa / nas-repo / nas.example.com 是别的名字。 */
const NAS_TOKEN_RE = /(?<![A-Za-z0-9_.-])nas(?![A-Za-z0-9_-]|\.[A-Za-z0-9])|ｎａｓ/i;
/** 投影里每个字符串叶子都不得把 nas 作为整 token 透出（不透明 id 跳过）。 */
function assertNoNasToken(value: unknown, label: string) {
  const walk = (node: unknown, path: string) => {
    if (typeof node === "string") {
      if (/^[a-z0-9]{20,36}$/.test(node)) return;
      assert.equal(NAS_TOKEN_RE.test(node), false, `${label} ${path} 泄露 ${JSON.stringify(node)}`);
    } else if (Array.isArray(node)) node.forEach((entry, index) => walk(entry, `${path}[${index}]`));
    else if (node && typeof node === "object" && !(node instanceof Date)) for (const [key, entry] of Object.entries(node)) walk(entry, `${path}.${key}`);
  };
  walk(value, "$");
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  // 后缀进了检出名与引用：避开本文件要查的片段
  do suffix = Math.random().toString(36).slice(2, 8); while (/nas|docs|lab|arpa/.test(suffix) || suffix.length < 6);
  const role = await db.role.create({ data: { key: `qa-r36-${suffix}`, name: "qa-r36", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r36-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());

  Object.assign(refs, { wtIdeo: `wt-r36-ideo-${suffix}`, wtRoot: `wt-r36-root-${suffix}`, ideoPlain: `R36Ideo_${suffix}`, rootPlain: `R36Root_${suffix}` });
  const ideoNames = [IDEO_INTERNAL, SOFT_HYPHEN_INTERNAL, IDEO_PUBLIC, IDEO_PUBLIC_UNICODE, SENTENCE, refs.ideoPlain];
  const ideoRefs = ideoNames.map((_, index) => `r36-ideo${index}-${suffix}`);
  const ideoRemote = `https://github.com/acme-r36-${suffix}/r36-ideo.git`;
  const rootNames = [...ROOT_LEAKING, ...ROOT_KEPT, refs.rootPlain];
  const rootRefs = rootNames.map((_, index) => `r36-root${index}-${suffix}`);
  Object.assign(refs, { ideo0: ideoRefs[0], root0: rootRefs[0] });
  const node = await db.orcaBridgeNode.create({
    data: { name: `R36ViewerNode_${suffix}`, tokenHash: `qa-r36-v-${suffix}`, tokenPrefix: `oa_qa_r36v_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.viewer },
  });

  // 全部数据经真实 ingest 入库：检出名、远端 URL、PR / Issue 的 url 与 title 都走 Bridge 上报路径
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r36-v-${suffix}`, `R36ViewerInst_${suffix}`, [
    ...ideoRefs.map((ref, index) => ({ ref, displayName: ideoNames[index], remotes: [{ name: "origin", url: ideoRemote }] })),
    ...rootRefs.map((ref, index) => ({ ref, displayName: rootNames[index], remotes: [{ name: "origin", url: ROOT_REMOTE }] })),
  ], [
    {
      workspaceKey: refs.wtIdeo,
      orcaRepoId: ideoRefs[0],
      name: `r36-ideo-wt-${suffix}`,
      linkedPr: { number: 1, url: IDEO_PUBLIC_URL, title: IDEO_PR_TITLE },
      linkedIssue: { number: 2, url: IDEO_INTERNAL_URL, title: IDEO_ISSUE_TITLE },
    },
    {
      workspaceKey: refs.wtRoot,
      orcaRepoId: rootRefs[0],
      name: `r36-root-wt-${suffix}`,
      linkedPr: { number: 7, url: ROOT_PR_URL, title: ROOT_PR_TITLE },
      linkedIssue: { number: 8, url: ROOT_ISSUE_URL, title: ROOT_ISSUE_TITLE },
    },
  ]), new Date());

  const project = await db.project.create({
    data: { code: `QAR36${suffix}`.toUpperCase().slice(0, 20), name: "QA Round36 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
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
  await bind("ideo", ideoRefs[0]);
  await bind("root", rootRefs[0]);
  for (const setup of await Promise.all(ideoRefs.map(setupByRef))) assert.equal(setup.projectId, ids["logical-ideo"], "六个 ideo 检出应归并到同一逻辑项目");
  for (const setup of await Promise.all(rootRefs.map(setupByRef))) assert.equal(setup.projectId, ids["logical-root"], "九个 root 检出应归并到同一逻辑项目");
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
const ownerRow = async (key: string) => {
  const row = (await listLogicalProjects(db, viewerActor()) as unknown as ListRow[]).find((p) => p.id === ids[`logical-${key}`]);
  assert.ok(row, `所有者列表缺少 ${key} 逻辑项目`);
  return row;
};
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
const sorted = (values: readonly string[]) => [...values].sort();

describe("R36-M1 IDNA 的 。（U+3002）与忽略字符（U+00AD 等）：URL authority 与裸域名同一口径", () => {
  it("成员列表与详情：docs。home。arpa、docs.home.ar\\u00ADpa、内网 URL 与 lab.home.arpa 0 泄露，公网 。 域名 / URL 与「。下一句」保留", async () => {
    const row = await memberRow("ideo");
    const detail = await memberDetail(ids["logical-ideo"]);
    const owner = await ownerDetail(ids["logical-ideo"]);
    for (const dto of [row, detail]) {
      // 派生名来自 docs。home。arpa 那个检出；含内网主机的别名整条丢弃
      assert.equal(dto.displayName, "内网地址");
      assert.deepEqual(sorted(dto.aliases), sorted([IDEO_PUBLIC, IDEO_PUBLIC_UNICODE, refs.ideoPlain, "r36-ideo"]));
      assert.equal(dto.projectKey, `github:acme-r36-${suffix}/r36-ideo`);
    }
    assert.deepEqual(
      sorted(detail.setups.map((s) => s.displayName)),
      sorted(["内网地址", "内网地址", IDEO_PUBLIC, IDEO_PUBLIC_UNICODE, SENTENCE_REDACTED, refs.ideoPlain]),
    );
    const wt = worktreeOf(detail, refs.wtIdeo);
    // 入库链接是 WHATWG 归一化后的公网地址；标题里的同一 URL 保留 。 原拼写
    assert.deepEqual(wt.linkedPr, { number: 1, url: "https://svc.home.arpa.example.com/org/r/pull/1", title: IDEO_PR_TITLE_REDACTED });
    assert.equal(wt.linkedPr?.url, worktreeOf(owner, refs.wtIdeo).linkedPr?.url);
    assert.deepEqual(wt.linkedIssue, { number: 2, url: null, title: IDEO_ISSUE_TITLE_REDACTED });
    assertNoNeedles([row, detail], IDEO_NEEDLES, "成员 ideo 投影");

    // 入库值：公网链接归一化后仍是公网，内网链接归一化成 docs.home.arpa
    const stored = await worktreeByKey(refs.wtIdeo);
    assert.equal((JSON.parse(stored.linkedPrJson!) as LinkDto).url, new URL(IDEO_PUBLIC_URL).href);
    assert.equal((JSON.parse(stored.linkedIssueJson!) as LinkDto).url, `https://docs.home.arpa/${OWNER_PATH}/repo/pull/1`);
    assert.equal(isInternalWebUrl((JSON.parse(stored.linkedIssueJson!) as LinkDto).url), true);
  });

  it("所有者投影：六个原始检出名、别名与 PR / Issue 标题原样保留", async () => {
    const row = await ownerRow("ideo");
    const detail = await ownerDetail(ids["logical-ideo"]);
    const names = [IDEO_INTERNAL, SOFT_HYPHEN_INTERNAL, IDEO_PUBLIC, IDEO_PUBLIC_UNICODE, SENTENCE, refs.ideoPlain];
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, IDEO_INTERNAL);
      assert.deepEqual(sorted(dto.aliases), sorted([...names.slice(1), "r36-ideo"]));
    }
    assert.deepEqual(sorted(detail.setups.map((s) => s.displayName)), sorted(names));
    const wt = worktreeOf(detail, refs.wtIdeo);
    assert.deepEqual(wt.linkedPr, { number: 1, url: new URL(IDEO_PUBLIC_URL).href, title: IDEO_PR_TITLE });
    assert.deepEqual(wt.linkedIssue, { number: 2, url: `https://docs.home.arpa/${OWNER_PATH}/repo/pull/1`, title: IDEO_ISSUE_TITLE });
  });

  it("纯函数：四个 IDNA 点与忽略字符写出的主机，在裸文本、URL、SCP、key、别名与链接对象里同一结论", () => {
    const hosts: [string, boolean][] = [
      [IDEO_INTERNAL, true],
      [SOFT_HYPHEN_INTERNAL, true],
      ["docs。home.arpa", true],
      ["docs.home。arpa", true],
      ["docs．home｡arpa", true],
      ["ｄｏｃｓ。ｈｏｍｅ。ａｒｐａ", true],
      ["git。corp", true],
      ["文件服务器。local", true],
      ["do\u00ADcs.ho\u00ADme.arpa", true],
      ["docs.home.ar\u200Bpa", true],
      ["docs.home.ar\u2060pa", true],
      ["docs.home.ar\uFEFFpa", true],
      ["docs.home.ar\u034Fpa", true],
      ["docs.home.ar\uFE0Fpa", true],
      ["docs\u00AD。home\u200B。arpa", true],
      ["10.0.0\u00AD.1", true],
      ["１０。０。０。１", true],
      [IDEO_PUBLIC, false],
      [IDEO_PUBLIC_UNICODE, false],
      ["svc.home.ar\u00ADpa.example.com", false],
      ["svc.home.arpa\u00AD.example.com", false],
      ["svc.home.arpa\u200B。example.com", false],
      ["exam\u00ADple.com", false],
      ["example。com", false],
      ["ｇｉｔｈｕｂ。ｃｏｍ", false],
      ["8.8.8\u00AD.8", false],
    ];
    for (const [host, internal] of hosts) {
      const label = JSON.stringify(host);
      const ascii = new URL(`https://${host}/x`).hostname;
      assert.equal(hostToAscii(host.toLowerCase()), ascii, `${label} 的 ASCII 形式`);
      assert.equal(canonicalHostName(host), ascii, `${label} 的规范形`);
      assert.equal(isInternalHost(ascii), internal, `${ascii} 归一化后分类`);
      assert.equal(isInternalHost(host), internal, `${label} 主机`);
      assert.equal(isInternalHost(`${host}:8443`), internal, `${label}:8443 主机`);
      assert.equal(redactInternalHosts(host), internal ? "内网地址" : host, `${label} 裸文本`);
      assert.equal(redactInternalHosts(`见 ${host}，完`), internal ? "见 内网地址，完" : `见 ${host}，完`, `${label} 句中`);
      assert.equal(redactInternalHosts(`(${host})`), internal ? "(内网地址)" : `(${host})`, `(${label})`);
      assert.equal(redactInternalHosts(`${host}。下一句`), internal ? "内网地址。下一句" : `${host}。下一句`, `${label} 后接中文句号`);
      assert.equal(redactInternalHosts(`${host}:8443 完`), internal ? "内网地址 完" : `${host}:8443 完`, `${label} 带端口`);
      for (const scheme of ["http", "https", "ssh", "git"]) {
        const url = `${scheme}://${host}/${OWNER_PATH}/repo/pull/1`;
        assert.equal(isNonPublicRemoteUrl(url), internal, `${JSON.stringify(url)} 远端`);
        assert.equal(redactInternalHosts(url), internal ? "[内网地址]" : url, `${JSON.stringify(url)} 文本`);
        assert.equal(redactInternalHosts(`<${url}>`), internal ? "<[内网地址]>" : `<${url}>`, `<${JSON.stringify(url)}> 文本`);
        assert.equal(redactInternalHosts(`fix ${url}，完`), internal ? "fix [内网地址]，完" : `fix ${url}，完`, `${JSON.stringify(url)} 句中`);
        assert.equal(redactInternalHosts(`fix ${url}。下一句`), internal ? "fix [内网地址]。下一句" : `fix ${url}。下一句`, `${JSON.stringify(url)} 后接中文句号`);
        assert.equal(redactInternalHosts(`[PR](${url}) 完`), internal ? "[PR]([内网地址]) 完" : `[PR](${url}) 完`, `${JSON.stringify(url)} Markdown`);
      }
      for (const url of [`https://${host}`, `https://${host}:8443`, `https://user@${host}:8443/x?y=1#z`]) {
        assert.equal(redactInternalHosts(`见 ${url} 完`), internal ? "见 [内网地址] 完" : `见 ${url} 完`, `${JSON.stringify(url)} 无路径 / 带端口`);
      }
      assert.equal(isInternalWebUrl(`https://${host}/org/r`), internal, `${label} webUrl 分类`);
      assert.equal(memberSafeWebUrl(`https://${host}/org/r`), internal ? null : `https://${ascii}/org/r`, `${label} webUrl 投影`);
      assert.equal(isNonPublicRemoteUrl(`git@${host}:org/r.git`), internal, `${label} SCP 远端`);
      assert.equal(redactInternalHosts(`git@${host}:org/r.git`), internal ? "[内网地址]" : `git@${host}:org/r.git`, `${label} SCP 文本`);
      assert.equal(memberSafeRemoteKey(`git:${host}/org/r`), internal ? "git:内网地址/r" : `git:${host}/org/r`, `${label} key`);
      assert.deepEqual(
        memberSafeProjectIdentity({ displayName: host, name: null, aliases: [host, `mirror ${host}`, "public-name"], remoteKeys: [], primaryRemoteKey: null, projectKey: "orca-project:r36" }).aliases,
        internal ? ["public-name"] : [host, `mirror ${host}`, "public-name"],
        `${label} 别名`,
      );
      assert.deepEqual(
        stripKnownHostsDeep({ url: `https://${host}/org/r`, title: `见 https://${host}/org/r 与 ${host}` }, []),
        internal ? { url: null, title: "见 [内网地址] 与 内网地址" } : { url: `https://${host}/org/r`, title: `见 https://${host}/org/r 与 ${host}` },
        `${label} 链接对象`,
      );
    }
  });

  it("纯函数：。 后面是域名的延续才连接标签，否则是中文句号", () => {
    const cases: [string, string][] = [
      [SENTENCE, SENTENCE_REDACTED],
      ["lab.home.arpa。", "内网地址。"],
      ["lab.home.arpa。 下一句", "内网地址。 下一句"],
      ["lab.home.arpa。下一句。再下一句", "内网地址。下一句。再下一句"],
      ["lab.home.arpa。详见 docs.example.com", "内网地址。详见 docs.example.com"],
      // 。 之后的非 ASCII 标签后面不是 . ． ｡ 这样明确的域名点：仍是句号
      ["lab.home.arpa。已完成。CI 通过", "内网地址。已完成。CI 通过"],
      [`${IDEO_INTERNAL}。下一句`, "内网地址。下一句"],
      [`https://lab.home.arpa。下一句`, "[内网地址]。下一句"],
      [`https://lab.home.arpa/x。下一句`, "[内网地址]。下一句"],
      [`${IDEO_INTERNAL_URL}。下一句`, "[内网地址]。下一句"],
      [`git@${IDEO_INTERNAL}:team/r.git。下一句`, "[内网地址]。下一句"],
      ["admin@lab.home.arpa。备注:见下", "admin@内网地址。备注:见下"],
      // 。 之后只剩一个标签时分不清是域名点还是句号：句号读法下前半段是内网就按句号处理
      ["lab.home.arpa。CI 已通过", "内网地址。CI 已通过"],
      ["https://lab.home.arpa。CI 已通过", "[内网地址]。CI 已通过"],
      ["地址是 10.0.0.1。Next", "地址是 内网地址。Next"],
      ["https://10.0.0.1。CI", "[内网地址]。CI"],
      [`${IDEO_INTERNAL}。CI`, "内网地址。CI"],
      [`https://docs。home。arpa。CI`, "[内网地址]。CI"],
      ["lab.home.arpa。OK。CI", "内网地址。OK。CI"],
      ["git.corp。example。com", "内网地址。example。com"],
      ["已完成。localhost", "内网地址"],
      // 。 连出的候选没有合法的主机形式：。 退回句号，各段各自分类
      ["内网 IP 10.0.0.1。2 分钟后恢复", "内网 IP 内网地址。2 分钟后恢复"],
      ["lab.home.arpa。2 分钟后", "内网地址。2 分钟后"],
      ["见 https://10.0.0.1。2 分钟后恢复", "见 [内网地址]。2 分钟后恢复"],
      ["https://lab.home.arpa:8443。CI", "[内网地址]。CI"],
      ["lab.home.arpa。10.0.0.1 不通", "内网地址。内网地址 不通"],
      // 。 后面是 IP 字面量 / URL / SCP 远端时不连接
      ["lab.home.arpa。fe80::1 不通", "内网地址。内网地址 不通"],
      [`${IDEO_INTERNAL}-fe80::1`, "内网地址-内网地址"],
      ["lab.home.arpa。https://example.com/x", "内网地址。https://example.com/x"],
      ["lab.home.arpa。git@github.com:org/r.git", "内网地址。git@github.com:org/r.git"],
      ["lab.home.arpa。见x.git@github.com:org/r", "内网地址。见x.git@github.com:org/r"],
      // 域名后面带端口
      [`${IDEO_INTERNAL}:8443。下一句`, "内网地址。下一句"],
      [`https://docs。home。arpa:8443/${OWNER_PATH}/repo。`, "[内网地址]。"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
      assert.equal(redactKnownHosts(input, ["git.corp"]), output, `${input}（已知主机清单）`);
    }
    for (const unchanged of [
      IDEO_PUBLIC,
      IDEO_PUBLIC_UNICODE,
      IDEO_PUBLIC_URL,
      `fix ${IDEO_PUBLIC_URL} 与 ${IDEO_PUBLIC}`,
      `见 ${IDEO_PUBLIC_URL}。下一句`,
      `见 ${IDEO_PUBLIC}。下一句`,
      `<${IDEO_PUBLIC_URL}>`,
      `[PR](${IDEO_PUBLIC_URL})`,
      "https://svc.home.arpa。例子.com/org/r/pull/1",
      "https://svc.home.arpa。中国/org/r",
      "https://svc.home.arpa。io/x",
      "https://svc.home.arpa。example.com:8443/x?tag=lab.home.arpa",
      "ssh://git@svc.home.arpa。example.com/org/r.git",
      "git@svc.home.arpa。example.com:org/r.git",
      "example。com",
      "https://example。com",
      "https://example。com/x",
      "svc。example。com",
      "svc。home。arpa。example。com",
      "https://svc。home。arpa。example。com",
      "https://example.com。OK",
      "已合并。CI 已通过",
      "完成。See README.md",
      "版本 1.2。3 个问题",
      "1.2。3",
      "文档。docx",
      "第一句。第二句。第三句",
      "https://example.com/a。下一句",
      "https://example.com。下一句",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa", "docs.home.arpa", "nas"]), unchanged, `${unchanged}（已知主机清单）`);
    }
  });

  it("纯函数：不可见格式字符不改变可见拼写的结论，IDNA 不接受的也按可见拼写分类", () => {
    const cases: [string, string][] = [
      // IDNA 不接受的零宽连字符 / 方向标记：URL 解析失败按内网，裸域名按去掉它们之后的拼写分类
      ["docs.home.ar\u200Dpa", "内网地址"],
      ["docs.home.ar\u200Cpa", "内网地址"],
      ["docs.home.ar\u200Epa", "内网地址"],
      ["https://docs.home.ar\u200Dpa/team/r", "[内网地址]"],
      ["git@docs.home.ar\u200Dpa:team/r.git", "[内网地址]"],
      ["local\u00ADhost", "内网地址"],
      ["\uFEFFlab.home.arpa", "内网地址"],
      ["lab.home.arpa\u200B", "内网地址"],
      ["mirror-10.0.0\u00AD.1", "mirror-内网地址"],
      ["地址是10.0.0\u200B.1。", "地址是内网地址。"],
      ["\u200Bfe80::1", "\u200B内网地址"],
      // URL 里的格式字符不截断 token：authority 里由 IDNA 忽略，路径里的 U+FEFF 是普通字符
      [`https://docs.home.ar\u00ADpa/${OWNER_PATH}/repo/pull/1 完`, "[内网地址] 完"],
      [`https://docs.home.arpa\uFEFF/${OWNER_PATH}/repo/pull/1 完`, "[内网地址] 完"],
      [`https://docs.home.arpa/${OWNER_PATH}\uFEFF/repo/pull/1 完`, "[内网地址] 完"],
      [`https://docs.home\u200B.arpa:8443/${OWNER_PATH}/repo 完`, "[内网地址] 完"],
    ];
    for (const [input, output] of cases) {
      assert.equal(redactInternalHosts(input), output, JSON.stringify(input));
      assert.equal(redactInternalHosts(output), output, `${JSON.stringify(input)} 幂等`);
    }
    for (const host of ["docs.home.ar\u200Dpa", "docs.home.ar\u200Epa", "lab.lo\u200Ccal"]) {
      assert.equal(isInternalHost(host), true, JSON.stringify(host));
      assert.equal(isNonPublicRemoteUrl(`git@${host}:team/r.git`), true, `${JSON.stringify(host)} SCP 远端`);
      assert.equal(isNonPublicRemoteUrl(`https://${host}/team/r.git`), true, `${JSON.stringify(host)} URL 远端`);
      assert.equal(memberSafeRemoteKey(`git:${host}/team/r`), "git:内网地址/r", `${JSON.stringify(host)} key`);
    }
    for (const unchanged of [
      "svc.home.arpa\u200E.example.com",
      "exam\u00ADple.com/path",
      "https://exam\u00ADple.com/pa\u00ADth?x=\u200B1",
      "https://example.com/a\uFEFFb",
      "mirror-8.8.8\u00AD.8",
      "soft\u00ADhyphen 与 zero\u200Bwidth",
      "\uFEFF# 标题",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, JSON.stringify(unchanged));
      assert.equal(redactKnownHosts(unchanged, ["lab.home.arpa", "nas"]), unchanged, `${JSON.stringify(unchanged)}（已知主机清单）`);
    }
  });
});

describe("R36-M2 带 DNS 根点的远端主机（https://ｎａｓ．/…）：已知主机清单与文本整 token 比对都去掉根点", () => {
  it("成员列表与详情：项目名、别名、检出名与 PR / Issue 标题里的 nas / ｎａｓ / nas. / ｎａｓ． 0 泄露，句末标点与 nasa 等保留", async () => {
    const setup = await setupByRef(refs.root0);
    // ingest 存的是 WHATWG 归一化写法，主机带着根点
    assert.equal(storedRemoteUrl(setup.remotesJson), `https://nas./${OWNER_PATH}/repo.git`);
    assert.equal(setup.canonicalKey, `git:nas./${OWNER_PATH}/repo`);
    assert.equal(setup.canonicalKey, canonicalRemoteKey(ROOT_REMOTE));
    assert.equal(isNonPublicRemoteUrl(ROOT_REMOTE), true);
    assert.deepEqual(collectInternalRemoteHosts([{ remotesJson: setup.remotesJson }]), ["nas"]);

    const row = await memberRow("root");
    const detail = await memberDetail(ids["logical-root"]);
    for (const dto of [row, detail]) {
      // 派生名来自 nas 那个检出；等于已知主机（任意写法、带不带根点）的别名整条丢弃
      assert.equal(dto.displayName, "内网地址");
      assert.deepEqual(sorted(dto.aliases), sorted([...ROOT_KEPT, refs.rootPlain, "repo"]));
      assert.equal(dto.projectKey, "git:内网地址/repo");
      assert.equal(dto.primaryRemoteKey, "git:内网地址/repo");
      assert.equal(dto.webUrl, null);
    }
    assert.deepEqual(row.remoteKeys, ["git:内网地址/repo"]);
    assert.deepEqual(
      sorted(detail.setups.map((s) => s.displayName)),
      sorted([...ROOT_LEAKING_REDACTED, ...ROOT_KEPT, refs.rootPlain]),
    );
    for (const s of detail.setups) {
      assert.equal(s.pushRemoteKey, "git:内网地址/repo");
      assert.deepEqual(s.remotes, [{ name: "origin", url: null }]);
    }
    const wt = worktreeOf(detail, refs.wtRoot);
    assert.deepEqual(wt.linkedPr, { number: 7, url: null, title: ROOT_PR_TITLE_REDACTED });
    assert.deepEqual(wt.linkedIssue, { number: 8, url: null, title: ROOT_ISSUE_TITLE_REDACTED });
    assertNoNasToken([row, detail], "成员 root 投影");
    assertNoNeedles([row, detail], [OWNER_PATH, "ｎａｓ"], "成员 root 投影");
  });

  it("所有者投影：九个原始检出名、别名、远端与 PR / Issue 标题原样保留", async () => {
    const row = await ownerRow("root");
    const detail = await ownerDetail(ids["logical-root"]);
    const names = [...ROOT_LEAKING, ...ROOT_KEPT, refs.rootPlain];
    for (const dto of [row, detail]) {
      assert.equal(dto.displayName, "nas");
      assert.deepEqual(sorted(dto.aliases), sorted([...names.slice(1), "repo"]));
      assert.equal(dto.projectKey, `git:nas./${OWNER_PATH}/repo`);
      assert.equal(dto.webUrl, parseGitRemote("origin", ROOT_REMOTE).webUrl);
    }
    assert.deepEqual(sorted(detail.setups.map((s) => s.displayName)), sorted(names));
    for (const s of detail.setups) assert.deepEqual(s.remotes, [{ name: "origin", url: `https://nas./${OWNER_PATH}/repo.git` }]);
    const wt = worktreeOf(detail, refs.wtRoot);
    assert.deepEqual(wt.linkedPr, { number: 7, url: new URL(ROOT_PR_URL).href, title: ROOT_PR_TITLE });
    assert.deepEqual(wt.linkedIssue, { number: 8, url: ROOT_ISSUE_URL, title: ROOT_ISSUE_TITLE });
  });

  it("纯函数：规范形去掉尾部根点，isInternalHost 对带 / 不带根点的主机同一结论", () => {
    const forms: [string, string, boolean][] = [
      ["nas", "nas", true],
      ["nas.", "nas", true],
      ["ｎａｓ．", "nas", true],
      ["ｎａｓ。", "nas", true],
      ["NAS｡", "nas", true],
      ["nas..", "nas", true],
      ["lab.home.arpa", "lab.home.arpa", true],
      ["lab.home.arpa.", "lab.home.arpa", true],
      ["lab.home.arpa..", "lab.home.arpa", true],
      ["LAB．home．arpa．", "lab.home.arpa", true],
      ["文件服务器.", new URL("https://文件服务器/").hostname, true],
      ["10.0.0.1.", "10.0.0.1", true],
      ["example.com", "example.com", false],
      ["example.com.", "example.com", false],
      ["ｅｘａｍｐｌｅ．ｃｏｍ．", "example.com", false],
      ["nas.example.com.", "nas.example.com", false],
      ["8.8.8.8.", "8.8.8.8", false],
    ];
    for (const [host, canonical, internal] of forms) {
      assert.equal(canonicalHostName(host), canonical, `${host} 的规范形`);
      assert.equal(canonicalHostName(canonical), canonical, `${canonical} 规范形幂等`);
      assert.equal(isInternalHost(host), internal, `${host} 主机`);
      assert.equal(isInternalHost(canonical), internal, `${canonical} 主机`);
      assert.equal(isInternalHost(`${host}:8443`), internal, `${host}:8443 主机`);
      assert.equal(isNonPublicRemoteUrl(`https://${host}/${OWNER_PATH}/repo.git`), internal, `${host} URL 远端`);
      assert.equal(isNonPublicRemoteUrl(`git@${host}:${OWNER_PATH}/repo.git`), internal, `${host} SCP 远端`);
      assert.equal(memberSafeRemoteKey(`git:${host}/${OWNER_PATH}/repo`), internal ? "git:内网地址/repo" : `git:${host}/${OWNER_PATH}/repo`, `${host} key`);
    }
    // IPv6 字面量的 zone 可以以点结尾，不当作根点裁掉
    assert.equal(canonicalHostName("[fe80::1%eth0.]"), "fe80::1%eth0.");
    assert.equal(isInternalHost("2001:db8::1%."), true);
  });

  it("纯函数：远端主机任意写法（带根点 / 全角 / URL / SCP / native key）都登记成同一个已知主机", () => {
    const remoteForms = [
      ROOT_REMOTE,
      new URL(ROOT_REMOTE).href,
      `https://nas./${OWNER_PATH}/repo.git`,
      `https://nas/${OWNER_PATH}/repo.git`,
      `ssh://git@NAS.:2222/${OWNER_PATH}/repo.git`,
      `git@nas.:${OWNER_PATH}/repo.git`,
      `git@ｎａｓ．:${OWNER_PATH}/repo.git`,
      `nas.:${OWNER_PATH}/repo.git`,
    ];
    const expectText = (hosts: readonly string[], label: string) => {
      const cases: [string, string][] = [
        ["nas", "内网地址"],
        ["ｎａｓ", "内网地址"],
        ["NAS", "内网地址"],
        ["nas.", "内网地址."],
        ["ｎａｓ．", "内网地址．"],
        ["ｎａｓ。", "内网地址。"],
        ["nas:8443", "内网地址"],
        ["n\u00ADas", "内网地址"],
        ["nas\u00AD.\u00AD", "内网地址"],
        ["连接 nas. 失败。", "连接 内网地址. 失败。"],
        ["见 nas, 以及 nas; (nas) nas! nas? 「nas」", "见 内网地址, 以及 内网地址; (内网地址) 内网地址! 内网地址? 「内网地址」"],
        ["nas。CI 已通过", "内网地址。CI 已通过"],
        ["nas。下一句", "内网地址。下一句"],
        ["已完成。nas 掉线", "已完成。内网地址 掉线"],
        ["已完成。ｎａｓ。", "已完成。内网地址。"],
        ["完成。nas。CI", "完成。内网地址。CI"],
        ["nas。OK。CI", "内网地址。OK。CI"],
        ["https://nas。OK。CI 完", "[内网地址]。OK。CI 完"],
        ["见 https://example.com。nas 掉线了", "见 https://example.com。内网地址 掉线了"],
        [`https://nas./${OWNER_PATH}/repo/pull/7 与 git@nas.:${OWNER_PATH}/repo.git`, "[内网地址] 与 [内网地址]"],
        [ROOT_PR_TITLE, ROOT_PR_TITLE_REDACTED],
        [ROOT_ISSUE_TITLE, ROOT_ISSUE_TITLE_REDACTED],
      ];
      for (const [input, output] of cases) {
        assert.equal(redactKnownHosts(input, hosts), output, `${label}：${JSON.stringify(input)}`);
        assert.equal(redactKnownHosts(output, hosts), output, `${label}：${JSON.stringify(input)} 幂等`);
      }
      for (const unchanged of ["nasa", "ｎａｓａ", "nas-repo", "nas_backup", "nas.example.com", "nas.example.com.", "nas。example.com", "https://nas。example.com/x", "my-nas", "nas.txt", "v1.2.", "完成.", "结束。", "a. b. c.", "e.g. 示例", "etc..."]) {
        assert.equal(redactKnownHosts(unchanged, hosts), unchanged, `${label}：${unchanged}`);
      }
      assert.deepEqual(
        memberSafeProjectIdentity({ displayName: "nas.", name: "ｎａｓ．", aliases: ["nas", "ｎａｓ", "nas.", "ｎａｓ．", "NAS", "mirror nas.", "nasa", "nas-repo", "nas.example.com", "public-name"], remoteKeys: [`git:nas./${OWNER_PATH}/repo`], primaryRemoteKey: `git:nas./${OWNER_PATH}/repo`, projectKey: `git:nas./${OWNER_PATH}/repo` }, hosts),
        { displayName: "内网地址.", name: "内网地址．", aliases: ["nasa", "nas-repo", "nas.example.com", "public-name"], remoteKeys: ["git:内网地址/repo"], primaryRemoteKey: "git:内网地址/repo", projectKey: "git:内网地址/repo" },
        `${label}：项目身份`,
      );
      assert.deepEqual(
        stripKnownHostsDeep({ number: 7, url: ROOT_PR_URL, title: ROOT_PR_TITLE }, hosts),
        { number: 7, url: null, title: ROOT_PR_TITLE_REDACTED },
        `${label}：链接对象`,
      );
    };
    for (const remote of remoteForms) {
      assert.equal(isNonPublicRemoteUrl(remote), true, `${remote} 远端`);
      const hosts = collectInternalRemoteHosts([{ remotesJson: JSON.stringify([{ name: "origin", url: remote }]) }]);
      assert.deepEqual(hosts, ["nas"], `${remote} 的已知主机清单`);
      expectText(hosts, remote);
    }
    assert.deepEqual(collectInternalRemoteHosts([{ remotesJson: "[]", orcaProjectId: `git:NAS.:8443/${OWNER_PATH}/repo` }]), ["nas"]);
    assert.deepEqual(
      collectInternalRemoteHosts([{ remotesJson: JSON.stringify(remoteForms.map((url, index) => ({ name: `r${index}`, url }))), orcaProjectId: `git:nas./${OWNER_PATH}/repo` }]),
      ["nas"],
      "同一主机的各种写法去重成一条",
    );
    // 清单由调用方直接给出、没有预先规范化时也一样
    for (const raw of [["nas."], ["NAS."], ["ｎａｓ．"], ["nas.."], ["nas"]]) expectText(raw, `原始清单 ${raw[0]}`);
    // 带根点的多段内网域名
    const dotted = collectInternalRemoteHosts([{ remotesJson: JSON.stringify([{ name: "origin", url: "https://git.intra.example.corp./team/r.git" }]) }]);
    assert.deepEqual(dotted, ["git.intra.example.corp"]);
    assert.equal(redactKnownHosts("连接 git.intra.example.corp. 失败", dotted), "连接 内网地址. 失败");
  });
});

describe("R36 新增的 。 / 格式字符规则保持线性", () => {
  const RUNS: [string, (input: string) => unknown][] = [["redactInternalHosts", redactInternalHosts], ["redactKnownHosts", (input) => redactKnownHosts(input, ["nas"])]];

  it("病态输入：长串 。 分隔的标签、长串格式字符与反复回退", async () => {
    const inputs: ((k: number) => string)[] = [
      (k) => "ａ。".repeat(2500 * k),
      (k) => `${"ａ。".repeat(2500 * k)}local`,
      (k) => `https://${"ａ。".repeat(2500 * k)}com/x`,
      (k) => "例。".repeat(2500 * k),
      (k) => `${"。例".repeat(2500 * k)}.com`,
      (k) => "１。".repeat(2500 * k),
      (k) => `${"a。".repeat(2500 * k)}5`,
      (k) => `https://${"a。".repeat(2500 * k)}5`,
      (k) => `x。${"例".repeat(5000 * k)}`,
      (k) => `https://x。${"例".repeat(5000 * k)}`,
      (k) => "x。例".repeat(1875 * k),
      (k) => "例。例.".repeat(1250 * k),
      (k) => "a\u00AD".repeat(5000 * k),
      (k) => `10.0.0.1${"\u00AD".repeat(5000 * k)}`,
      (k) => `${"\u00AD".repeat(5000 * k)}10.0.0.1`,
      (k) => `${"x。".repeat(2500 * k)}fe80::1`,
      (k) => `git@${"ａ。".repeat(100)}local:${"a/".repeat(2500 * k)}`,
      (k) => "u@x。".repeat(1250 * k),
      (k) => `u@${"例".repeat(300)}。`.repeat(250 * k),
      (k) => "https://a。b ".repeat(1000 * k),
      (k) => "lab.home.arpa。CI ".repeat(1000 * k),
    ];
    for (const input of inputs) {
      for (const [name, run] of RUNS) await assertLinearTime(`${name} ${JSON.stringify(input(1).slice(0, 24))}…`, run, input, 8);
    }
  });
});
