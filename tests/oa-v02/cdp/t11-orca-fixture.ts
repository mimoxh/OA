// T11 走查的 Orca 数据：种子库没有主机和 Bot，这里用验收测试的假 Bridge 给走查实例同步一台主机，绑定到 PRJ0001，并共享一条会话。
// 只给 verify-oa 起的实例用，在 launch 之后、drive 之前跑一次（用法见 t11-project-orca.mjs 顶部）。DATABASE_URL 必须指向 .verify-instances 里的库。
import assert from "node:assert/strict";
import { addBotMember, enableOrcaAndPms, registerOwnerNode, seedProjectBinding, type V5User } from "../../orca/v5-harness";
import { db } from "@/lib/db";

async function main() {
  assert.match(process.env.DATABASE_URL ?? "", /\.verify-instances[\\/]slot\d+[\\/]oa\.db$/, "只能写走查实例的库");
  const user = async (email: string): Promise<V5User> => db.user.findUniqueOrThrow({ where: { email }, select: { id: true, name: true, email: true } });
  await enableOrcaAndPms();
  const admin = await user("admin@demo.com");
  const project = await db.project.findUniqueOrThrow({ where: { code: "PRJ0001" }, select: { id: true, code: true, name: true } });
  const node = await registerOwnerNode(admin, { botNames: {} });
  await seedProjectBinding(project, node);
  const bot = Object.values(node.bots)[0];
  const mounted = await addBotMember(admin, project.id, bot.id);
  assert.ok(mounted.ok, "Bot 应能加入项目");
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { instance: { installationId: node.installationId }, displayName: "OA", removedAt: null }, select: { id: true, instanceId: true, projectId: true } });
  const host = await db.orcaHost.findFirstOrThrow({ where: { node: { createdById: admin.id } }, select: { id: true, name: true } });
  const session = (key: string, title: string, shared: boolean) =>
    db.orcaSession.create({
      data: { sessionKey: key, orcaSessionId: key, hostId: host.id, botId: bot.id, title, instanceId: setup.instanceId, hostSetupId: setup.id, ...(shared && { sharedProjectId: project.id, sharedAt: new Date() }) },
    });
  await session("t11-shared", "修复登录页在窄屏下的错位", true);
  await session("t11-private", "没有共享出来的会话", false);
  console.log(JSON.stringify({ project: project.id, orcaProject: setup.projectId, bot: bot.name, host: host.name, node: node.nodeName }));
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
