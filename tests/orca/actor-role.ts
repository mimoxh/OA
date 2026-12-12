/** 测试用：把合成 OrcaActor 的权限/数据范围同步成数据库角色，供写事务内重新鉴权使用。 */
import type { db } from "@/lib/db";
import type { OrcaActor } from "@/lib/orca/guard";

let seq = 0;

export async function syncActorRole(database: typeof db, actor: OrcaActor): Promise<void> {
  seq += 1;
  const role = await database.role.create({
    data: {
      key: `orca-test-actor-${actor.id}-${seq}`,
      name: `orca-test-actor-${seq}`,
      permissions: JSON.stringify(actor.permissions),
      permVersion: 2,
      dataScopes: JSON.stringify(actor.dataScopes),
    },
  });
  await database.userRole.deleteMany({ where: { userId: actor.id } });
  await database.user.update({ where: { id: actor.id }, data: { roleId: role.id } });
}
