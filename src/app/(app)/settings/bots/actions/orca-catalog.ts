"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { audit } from "@/lib/services/notify";
import { customModelSchema, deleteCustomModel, deleteSnapshotById, revealSyncKey, rotateSyncKey, upsertCustomModel } from "@/lib/im/orca-catalog-sync";
import { invalidateOrcaCatalogCache } from "@/lib/im/orca-catalog-service";

const id = z.string().min(1);

function catalogChanged() {
  invalidateOrcaCatalogCache();
  revalidatePath("/settings/bots");
}

/** 生成 / 重置 Orca 目录同步密钥（旧密钥立即失效） */
export async function rotateOrcaSyncKeyAction() {
  return runAction("settings:orca_catalog", async (user) => {
    const token = await rotateSyncKey(db, user.id);
    await audit(db, { entityType: "orca_catalog", entityId: "sync_key", action: "rotate_token", userId: user.id });
    revalidatePath("/settings/bots");
    return { token };
  });
}

export async function revealOrcaSyncKeyAction() {
  return runAction("settings:orca_catalog", async () => {
    const token = await revealSyncKey(db);
    if (!token) throw new Error("同步密钥不存在或无法解密，请重置密钥");
    return { token };
  });
}

export async function addOrcaCustomModelAction(input: z.input<typeof customModelSchema>) {
  return runAction("settings:orca_catalog", async (user) => {
    const m = await upsertCustomModel(db, input, user.id);
    await audit(db, { entityType: "orca_catalog", entityId: m.id, action: "add_model", detail: `${m.agent} / ${m.modelId}`, userId: user.id });
    catalogChanged();
    return m;
  });
}

export async function removeOrcaCustomModelAction(modelId: string) {
  return runAction("settings:orca_catalog", async (user) => {
    const mid = parseInput(id, modelId);
    await deleteCustomModel(db, mid);
    await audit(db, { entityType: "orca_catalog", entityId: mid, action: "remove_model", userId: user.id });
    catalogChanged();
  });
}

/** 按不透明快照 id 删除（设置页从不下发原始来源主机名）；审计只记脱敏后的主机展示值 */
export async function deleteOrcaSnapshotAction(snapshotId: string) {
  return runAction("settings:orca_catalog", async (user) => {
    const sid = parseInput(id.max(64), snapshotId);
    const removed = await deleteSnapshotById(db, sid);
    if (removed) {
      const shown = removed.label ?? removed.host ?? "主机名已隐藏";
      await audit(db, { entityType: "orca_catalog", entityId: sid, action: "delete_snapshot", detail: `删除主机「${shown}」的目录快照`, userId: user.id });
    }
    catalogChanged();
  });
}
