// 已软删除（removedAt 非空）的检出不再显示、计数、作为可见依据、接收指令，也不参与项目归并；同一行恢复后一切照旧。
import "./setup-db";
import { actorOf, createUser, enableOrcaAndPms, grantAs, registerOwnerNode, seedProject, seedProjectBinding, type OwnerNode, type V5User } from "./v5-harness";
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { enqueueOrcaCommand, resolveCommandTarget } from "@/lib/orca/commands";
import { OrcaPluginError } from "@/lib/orca/guard";
import { getSessionDetail, updateProjectBindingPolicy } from "@/lib/orca/service";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { reconcileAndPersistProjects } from "@/lib/orca/v3/projects";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { runSqliteImmediateTx } from "@/lib/orca/v3/tx";

const tag = Math.random().toString(36).slice(2, 8);
let owner: V5User;
let member: V5User;
let node: OwnerNode;
let setup: { id: string; instanceId: string; projectId: string; legacyRepoId: string; orcaRepoId: string };
let seq = 0;

const setRemoved = (id: string, removed: boolean) => db.orcaHostSetup.update({ where: { id }, data: { removedAt: removed ? new Date() : null } });

/** 在节点实例上再造一个检出；remote 不同则归到不同逻辑项目 */
async function createSetup(instanceId: string, data: { orcaRepoId?: string; projectId?: string | null; removed?: boolean } = {}) {
  seq += 1;
  const name = `rr-${tag}-${seq}`;
  return db.orcaHostSetup.create({
    data: {
      instanceId,
      orcaRepoId: data.orcaRepoId ?? name,
      displayName: name,
      kind: "git",
      projectId: data.projectId ?? null,
      remotesJson: JSON.stringify([{ name: "origin", url: `https://github.com/rr/${name}.git` }]),
      removedAt: data.removed ? new Date() : null,
    },
  });
}

async function createProject(label: string) {
  seq += 1;
  return db.orcaProject.create({ data: { projectKey: `rr-${label}-${tag}-${seq}`, kind: "git", displayName: `${label}-${tag}-${seq}` } });
}

async function expectPluginError(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (e: unknown) => e instanceof OrcaPluginError && e.status === status && e.code === code);
}

before(async () => {
  await enableOrcaAndPms();
  owner = await createUser("检出所有者");
  member = await createUser("项目成员");
  node = await registerOwnerNode(owner);
  const row = await db.orcaHostSetup.findFirstOrThrow({ where: { instance: { installationId: node.installationId }, displayName: "OA", removedAt: null } });
  assert.ok(row.projectId && row.legacyRepoId);
  setup = { id: row.id, instanceId: row.instanceId, projectId: row.projectId, legacyRepoId: row.legacyRepoId, orcaRepoId: row.orcaRepoId };
});

afterEach(async () => {
  await db.orcaHostSetup.update({ where: { id: setup.id }, data: { removedAt: null, projectId: setup.projectId } });
});

after(async () => {
  await db.$disconnect();
});

describe("指令不再路由到已移除的检出", () => {
  it("按检出 id 解析目标：已移除视同不存在", async () => {
    assert.equal((await resolveCommandTarget(db, { hostSetupId: setup.id })).instanceId, setup.instanceId);
    await setRemoved(setup.id, true);
    await expectPluginError(resolveCommandTarget(db, { hostSetupId: setup.id }), 404, "not_found");
  });

  it("只带仓库 id 的研发指令命中已移除检出时同样 409，不落指令", async () => {
    const enqueue = (payload: Record<string, unknown>) =>
      runSqliteImmediateTx(db, (tx) => enqueueOrcaCommand(tx, { nodeId: "", targetInstanceId: setup.instanceId, commandType: "task.direct_develop", payload }));
    assert.equal((await enqueue({ orcaRepoId: setup.orcaRepoId })).status, "QUEUED");
    await setRemoved(setup.id, true);
    const before = await db.orcaCommand.count();
    await expectPluginError(enqueue({ orcaRepoId: setup.orcaRepoId }), 409, "host_setup_removed");
    await expectPluginError(enqueue({ targetRepoId: setup.legacyRepoId }), 409, "host_setup_removed");
    assert.equal(await db.orcaCommand.count(), before);
  });
});

describe("会话与 Worker 视图不再带出已移除检出的逻辑项目", () => {
  let sessionId: string;
  let worker: { dispatchId: string; hostSetupId: string | null; orcaSessionId: string | null; executorInstanceId: string | null };

  before(async () => {
    const session = await db.orcaSession.findFirstOrThrow({ where: { instanceId: setup.instanceId, botId: node.bots.mimo.id, isHomeChat: true } });
    sessionId = session.id;
    await db.orcaSession.update({ where: { id: sessionId }, data: { hostSetupId: setup.id, orcaProjectRefId: null } });
    // 同一逻辑项目还有别的有效检出：下面看到的变化只来自这一处检出被移除
    await createSetup(setup.instanceId, { projectId: setup.projectId });

    const project = await seedProject(owner, [{ user: member, role: "member" }]);
    await seedProjectBinding(project, node);
    const task = await db.task.create({ data: { projectId: project.id, title: `rr 任务 ${tag}`, no: 1, reporterId: owner.id } });
    const dispatchId = `rr-worker-${tag}`;
    await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: project.id, targetRepoId: setup.legacyRepoId, assignedBotId: node.bots.mimo.id, baseBranch: "main", remoteDispatchId: dispatchId, status: "DEVELOPING" } });
    worker = await db.orcaWorker.create({ data: { dispatchId, state: "running", hostSetupId: setup.id, executorInstanceId: setup.instanceId, orcaSessionId: session.orcaSessionId } });
    // 成员看得到 Bot 会话（被授权使用 Bot），机器不是自己的：能否看到 Worker 只取决于检出所属的逻辑项目
    await grantAs(owner, node.bots.mimo.id, member, "USE");
  });

  it("会话详情不显示所属逻辑项目", async () => {
    const viewer = await actorOf(owner);
    assert.equal((await getSessionDetail(db, viewer, sessionId)).project?.orcaProjectId, setup.projectId);
    await setRemoved(setup.id, true);
    assert.equal((await getSessionDetail(db, viewer, sessionId)).project, null);
  });

  it("会话列表不显示所属逻辑项目，会话本身仍在", async () => {
    const viewer = await actorOf(owner);
    const listed = async () => (await listV3Sessions(db, viewer, { botId: node.bots.mimo.id, limit: 100 })).items.find((s) => s.id === sessionId);
    assert.ok((await listed())?.projectName);
    await setRemoved(setup.id, true);
    const row = await listed();
    assert.ok(row);
    assert.equal(row.projectName, null);
  });

  it("总览的 Worker 不再归到该逻辑项目，所有者仍看到 Worker", async () => {
    const viewer = await actorOf(owner);
    const shown = async () => ((await loadOrcaOverview(db, viewer)).activeWorkers as { dispatchId: string; orcaProjectId: string | null }[]).find((w) => w.dispatchId === worker.dispatchId);
    assert.equal((await shown())?.orcaProjectId, setup.projectId);
    await setRemoved(setup.id, true);
    const row = await shown();
    assert.ok(row);
    assert.equal(row.orcaProjectId, null);
  });

  it("项目成员不能凭已移除的检出看到 Worker", async () => {
    const seen = async () => (await filterVisibleWorkers(db, await resolveV3Access(db, await actorOf(member)), [worker])).length;
    assert.equal(await seen(), 1);
    await setRemoved(setup.id, true);
    assert.equal(await seen(), 0);
  });
});

describe("项目归并与绑定修复不受已移除检出影响", () => {
  it("已移除检出与有效检出同 orcaRepoId 时，有效检出照常归入逻辑项目", async () => {
    const other = await db.orcaInstance.create({ data: { installationId: `rr-old-${tag}`, name: "旧安装", authority: "bridge" } });
    const live = await createSetup(setup.instanceId);
    await createSetup(other.id, { orcaRepoId: live.orcaRepoId, removed: true });
    await reconcileAndPersistProjects(db);
    assert.ok((await db.orcaHostSetup.findUniqueOrThrow({ where: { id: live.id } })).projectId);
  });

  it("默认检出已移除且曾属于别的逻辑项目：旧绑定照常上提到仓库所在逻辑项目", async () => {
    const other = await createProject("other");
    await createSetup(setup.instanceId, { projectId: other.id });
    const gone = await createSetup(setup.instanceId, { projectId: other.id, removed: true });
    const project = await seedProject(owner, []);
    const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId, isPrimary: true, defaultHostSetupId: gone.id } });
    await reconcileAndPersistProjects(db);
    const fixed = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(fixed.orcaProjectRefId, (await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setup.id } })).projectId);
    assert.notEqual(fixed.defaultHostSetupId, gone.id);
  });

  it("PINNED 绑定的默认检出已移除时，绑定的逻辑项目不会被改成那个检出原来的项目", async () => {
    const other = await createProject("pinned-other");
    await createSetup(setup.instanceId, { projectId: other.id });
    const gone = await createSetup(setup.instanceId, { projectId: other.id, removed: true });
    const project = await seedProject(owner, []);
    const binding = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: setup.legacyRepoId, isPrimary: true, orcaProjectRefId: setup.projectId, defaultHostSetupId: gone.id, hostPolicy: "PINNED" },
    });
    await reconcileAndPersistProjects(db);
    const fixed = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(fixed.orcaProjectRefId, (await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setup.id } })).projectId);
    assert.notEqual(fixed.defaultHostSetupId, gone.id);
  });
});

describe("保存绑定策略", () => {
  it("默认检出在预检之后、写锁之前被移除：整笔保存 400，不写入其他策略", async () => {
    const project = await seedProject(owner, []);
    await seedProjectBinding(project, node);
    let removed = false;
    // 预检读完、写事务打开前，同步把检出软删除
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return async (fn: never, options: never) => {
          if (!removed) {
            removed = true;
            await setRemoved(setup.id, true);
          }
          return target.$transaction(fn, options);
        };
      },
    });
    await expectPluginError(
      updateProjectBindingPolicy(racing, await actorOf(owner), { projectId: project.id, repoId: setup.legacyRepoId, defaultHostSetupId: setup.id, targetBranch: "release" }),
      400,
      "invalid_payload",
    );
    assert.equal(removed, true);
    assert.equal((await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project.id } })).targetBranch, "main");
  });
});
