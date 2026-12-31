import { db, type DbClient } from "@/lib/db";
import { MODULES, isAlwaysOnModule, isDefaultEnabledModule, type ModuleKey } from "@/lib/permissions";

// 该文件同时被 Next 服务端与 server/collab.ts（tsx）使用，不能引入 next/*。
/** 停用的应用。常驻能力不在其中，即使库里留着旧版写入的停用记录 */
export async function getDisabledApps(client: DbClient = db): Promise<Set<ModuleKey>> {
  const rows = await client.appSetting.findMany({ select: { key: true, enabled: true } });
  const configured = new Map(rows.map((r) => [r.key, r.enabled]));
  return new Set(
    MODULES.map((m) => m.key).filter((k) => {
      if (isAlwaysOnModule(k)) return false;
      const flag = configured.get(k);
      return flag === undefined ? !isDefaultEnabledModule(k) : !flag;
    }),
  );
}

export async function getEnabledAppKeys(client: DbClient = db): Promise<Set<ModuleKey>> {
  const disabled = await getDisabledApps(client);
  return new Set(MODULES.map((m) => m.key).filter((k) => !disabled.has(k)));
}
