import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import type { OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { decideSuggestion, mergeProjects, renameProject, splitSetup } from "@/lib/orca/v3/projects";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";

function actor(id: string, permissions: string[]): OrcaActor {
  return { id, permissions, dataScopes: {}, roleKey: "member" } as unknown as OrcaActor;
}

async function boot() {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3-project-admin-${suffix}`, name: "v3项目管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const adminUser = await db.user.create({ data: { email: `v3-projects-admin-${suffix}@oa.test`, name: "v3项目管理员", passwordHash: "h", roleId: role.id } });
  const memberUser = await db.user.create({ data: { email: `v3-projects-member-${suffix}@oa.test`, name: "普通成员", passwordHash: "h", roleId: role.id } });
  const windows = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-p-${suffix}`, tokenPrefix: `oa_orca_winp_${suffix}`, platform: "win32" } });
  const mac = await db.orcaBridgeNode.create({ data: { name: "MacBook", tokenHash: `hash-mac-p-${suffix}`, tokenPrefix: `oa_orca_macp_${suffix}`, platform: "darwin" } });
  const payloads = retargetV3Payloads(buildV3Payloads(), `desktop-install-${suffix}`, `macbook-install-${suffix}`);
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 16)));
  await ingestBridgeSyncV3(db, mac, payloads.mac, new Date(Date.UTC(2026, 11, 8, 16, 1)));
  return { admin: actor(adminUser.id, ["admin", "orca:admin"]), member: actor(memberUser.id, ["orca:view"]), nodes: { windows, mac }, payloads, adminUser };
}

async function syncAgain(nodes: Awaited<ReturnType<typeof boot>>["nodes"], payloads: ReturnType<typeof buildV3Payloads>) {
  for (let i = 0; i < 3; i++) {
    await ingestBridgeSyncV3(db, nodes.windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 17, i)));
    await ingestBridgeSyncV3(db, nodes.mac, payloads.mac, new Date(Date.UTC(2026, 11, 8, 17, i)));
  }
}

describe("Orca v3 project overrides", () => {
  it("split / merge / rename / suggestion decisions persist across later syncs", async () => {
    const { admin, member, nodes, payloads } = await boot();
    assert.equal(await db.orcaProject.count(), 19);

    const ziwei = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "ziwei-doushu" } });
    const noco = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "Nocobase_agent" } });
    await mergeProjects(db, admin, ziwei.orcaRepoId, noco.orcaRepoId);
    assert.equal(await db.orcaProject.count(), 18);
    const merged = await db.orcaProject.findFirstOrThrow({ where: { hostSetups: { some: { id: ziwei.id } } }, include: { hostSetups: true } });
    assert.equal(merged.hostSetups.length, 2);

    await renameProject(db, admin, merged.id, "合成合并项目");
    assert.equal((await db.orcaProject.findUniqueOrThrow({ where: { id: merged.id } })).customName, "合成合并项目");

    await splitSetup(db, admin, ziwei.orcaRepoId);
    assert.equal(await db.orcaProject.count(), 19);
    await syncAgain(nodes, payloads);
    assert.equal(await db.orcaProject.count(), 19, "SPLIT survives repeated syncs");
    assert.equal(await db.orcaProject.count({ where: { customName: "合成合并项目" } }), 1, "RENAME survives repeated syncs");

    await mergeProjects(db, admin, ziwei.orcaRepoId, noco.orcaRepoId);
    await syncAgain(nodes, payloads);
    assert.equal(await db.orcaProject.count(), 18, "later MERGE overrides earlier SPLIT");

    const ultra = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "ultra20" } });
    const qoder = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "qoder" } });
    const sg = await db.orcaProjectMergeSuggestion.create({
      data: { pairKey: [ultra.orcaRepoId, qoder.orcaRepoId].sort().join("|"), setupRefA: ultra.orcaRepoId, setupRefB: qoder.orcaRepoId, rule: "C_REMOTE_OVERLAP", reason: "合成测试建议" },
    });
    await decideSuggestion(db, admin, sg.id, "ACCEPT");
    assert.equal((await db.orcaProjectMergeSuggestion.findUniqueOrThrow({ where: { id: sg.id } })).status, "ACCEPTED");
    await syncAgain(nodes, payloads);
    const ultraProject = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: ultra.id } });
    const qoderProject = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: qoder.id } });
    assert.equal(ultraProject.projectId, qoderProject.projectId, "ACCEPT writes a surviving MERGE override");

    const sgIgnore = await db.orcaProjectMergeSuggestion.create({
      data: { pairKey: "ignore:test", setupRefA: ultra.orcaRepoId, setupRefB: noco.orcaRepoId, rule: "C_REMOTE_OVERLAP", reason: "合成忽略建议" },
    });
    await decideSuggestion(db, admin, sgIgnore.id, "IGNORE");
    assert.equal((await db.orcaProjectMergeSuggestion.findUniqueOrThrow({ where: { id: sgIgnore.id } })).status, "IGNORED");

    const beforeAudits = await db.auditLog.count({ where: { action: "denied" } });
    await assert.rejects(() => mergeProjects(db, member, ziwei.orcaRepoId, noco.orcaRepoId), (e: unknown) => (e as { status?: number }).status === 403);
    assert.ok((await db.auditLog.count({ where: { action: "denied" } })) > beforeAudits, "non-admin denial audited");
  });

  it("merging two Orca projects re-points OA bindings from both sides", async () => {
    const { admin, adminUser } = await boot();
    const ziwei = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "ziwei-doushu" }, include: { project: true } });
    const noco = await db.orcaHostSetup.findFirstOrThrow({ where: { displayName: "Nocobase_agent" }, include: { project: true } });
    assert.ok(ziwei.legacyRepoId && noco.legacyRepoId);
    const p1 = await db.project.create({ data: { code: `V3BIND1${Date.now().toString(36)}`.slice(0,20), name: "绑定项目一", ownerId: adminUser.id } });
    const p2 = await db.project.create({ data: { code: `V3BIND2${Date.now().toString(36)}x`.slice(0,20), name: "绑定项目二", ownerId: adminUser.id } });
    const b1 = await db.projectOrcaBinding.create({ data: { projectId: p1.id, repoId: ziwei.legacyRepoId, isPrimary: true } });
    const b2 = await db.projectOrcaBinding.create({ data: { projectId: p2.id, repoId: noco.legacyRepoId, isPrimary: true } });

    await mergeProjects(db, admin, ziwei.orcaRepoId, noco.orcaRepoId);
    const after1 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: b1.id } });
    const after2 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: b2.id } });
    assert.ok(after1.orcaProjectRefId);
    assert.equal(after1.orcaProjectRefId, after2.orcaProjectRefId);
    assert.equal(after1.defaultHostSetupId, ziwei.id);
    assert.equal(after2.defaultHostSetupId, noco.id);
  });
});
