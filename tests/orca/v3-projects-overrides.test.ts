import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { reconcileAndPersistProjects } from "@/lib/orca/v3/projects";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";

async function boot() {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3-project-admin-${suffix}`, name: "v3项目管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const adminUser = await db.user.create({ data: { email: `v3-projects-admin-${suffix}@oa.test`, name: "v3项目管理员", passwordHash: "h", roleId: role.id } });
  const windows = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-p-${suffix}`, tokenPrefix: `oa_orca_winp_${suffix}`, platform: "win32" } });
  const mac = await db.orcaBridgeNode.create({ data: { name: "MacBook", tokenHash: `hash-mac-p-${suffix}`, tokenPrefix: `oa_orca_macp_${suffix}`, platform: "darwin" } });
  const payloads = retargetV3Payloads(buildV3Payloads(), `desktop-install-${suffix}`, `macbook-install-${suffix}`);
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 16)));
  await ingestBridgeSyncV3(db, mac, payloads.mac, new Date(Date.UTC(2026, 11, 8, 16, 1)));
  return { nodes: { windows, mac }, payloads, adminUser };
}

async function syncAgain(nodes: Awaited<ReturnType<typeof boot>>["nodes"], payloads: ReturnType<typeof buildV3Payloads>) {
  for (let i = 0; i < 3; i++) {
    await ingestBridgeSyncV3(db, nodes.windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 17, i)));
    await ingestBridgeSyncV3(db, nodes.mac, payloads.mac, new Date(Date.UTC(2026, 11, 8, 17, i)));
  }
}

describe("Orca v3 project overrides (existing OrcaProjectMergeOverride preserved across syncs)", () => {
  it("existing SPLIT / MERGE / RENAME overrides persist across later syncs", async () => {
    const { nodes, payloads, adminUser } = await boot();
    assert.equal(await db.orcaProject.count(), 19);

    const ziwei = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "ziwei-doushu" } });
    const noco = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "Nocobase_agent" } });
    await db.orcaProjectMergeOverride.create({ data: { kind: "MERGE", setupRefA: ziwei.orcaRepoId, setupRefB: noco.orcaRepoId, createdById: adminUser.id } });
    await reconcileAndPersistProjects(db);
    assert.equal(await db.orcaProject.count(), 18);
    const merged = await db.orcaProject.findFirstOrThrow({ where: { hostSetups: { some: { id: ziwei.id } } }, include: { hostSetups: true } });
    assert.equal(merged.hostSetups.length, 2);

    await db.orcaProjectMergeOverride.create({ data: { kind: "RENAME", setupRefA: ziwei.orcaRepoId, setupRefB: null, customName: "合成合并项目", createdById: adminUser.id } });
    await reconcileAndPersistProjects(db);
    assert.equal((await db.orcaProject.findUniqueOrThrow({ where: { id: merged.id } })).customName, "合成合并项目");

    await db.orcaProjectMergeOverride.create({ data: { kind: "SPLIT", setupRefA: ziwei.orcaRepoId, setupRefB: null, createdById: adminUser.id } });
    await reconcileAndPersistProjects(db);
    assert.equal(await db.orcaProject.count(), 19);
    await syncAgain(nodes, payloads);
    assert.equal(await db.orcaProject.count(), 19, "SPLIT survives repeated syncs");
    assert.equal(await db.orcaProject.count({ where: { customName: "合成合并项目" } }), 1, "RENAME survives repeated syncs");

    await db.orcaProjectMergeOverride.create({ data: { kind: "MERGE", setupRefA: ziwei.orcaRepoId, setupRefB: noco.orcaRepoId, createdById: adminUser.id } });
    await reconcileAndPersistProjects(db);
    await syncAgain(nodes, payloads);
    assert.equal(await db.orcaProject.count(), 18, "later MERGE overrides earlier SPLIT");
  });

  it("merging two Orca projects via override re-points OA bindings from both sides", async () => {
    const { adminUser } = await boot();
    const ziwei = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "ziwei-doushu" }, include: { project: true } });
    const noco = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "Nocobase_agent" }, include: { project: true } });
    assert.ok(ziwei.legacyRepoId && noco.legacyRepoId);
    const p1 = await db.project.create({ data: { code: `V3BIND1${Date.now().toString(36)}`.slice(0,20), name: "绑定项目一", ownerId: adminUser.id } });
    const p2 = await db.project.create({ data: { code: `V3BIND2${Date.now().toString(36)}x`.slice(0,20), name: "绑定项目二", ownerId: adminUser.id } });
    const b1 = await db.projectOrcaBinding.create({ data: { projectId: p1.id, repoId: ziwei.legacyRepoId, isPrimary: true } });
    const b2 = await db.projectOrcaBinding.create({ data: { projectId: p2.id, repoId: noco.legacyRepoId, isPrimary: true } });

    await db.orcaProjectMergeOverride.create({ data: { kind: "MERGE", setupRefA: ziwei.orcaRepoId, setupRefB: noco.orcaRepoId, createdById: adminUser.id } });
    await reconcileAndPersistProjects(db);
    const after1 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: b1.id } });
    const after2 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: b2.id } });
    assert.ok(after1.orcaProjectRefId);
    assert.equal(after1.orcaProjectRefId, after2.orcaProjectRefId);
    assert.equal(after1.defaultHostSetupId, ziwei.id);
    assert.equal(after2.defaultHostSetupId, noco.id);
  });
});
