import "server-only";
import { db } from "@/lib/db";
import { discardImage } from "./store";
import { PROFILE_BG_KEY_RE, isProfileBgMime, isProfileBgPreset } from "./model";
import type { Appearance } from "@/generated/prisma/client";

function background(row: Appearance | null) {
  if (row?.image && PROFILE_BG_KEY_RE.test(row.image) && isProfileBgMime(row.mime))
    return `/api/appearance/${encodeURIComponent(row.id)}?v=${row.image}`;
  return row?.preset === "white" || isProfileBgPreset(row?.preset) ? row.preset : null;
}

export async function appearance(id: string) {
  const rows = await db.appearance.findMany({ where: { id: { in: [id, "default"] } } });
  const personal = background(rows.find((r) => r.id === id) ?? null);
  const shared = background(rows.find((r) => r.id === "default") ?? null) ?? "white";
  return { personal, shared, active: personal ?? shared };
}

export async function replaceAppearance(id: string, preset: string | null, image: string | null = null, mime: string | null = null) {
  const data = { preset, image, mime };
  try {
    const old = await db.$transaction(async (tx) => {
      const prior = await tx.appearance.findUnique({ where: { id } });
      if (preset || image) await tx.appearance.upsert({ where: { id }, create: { id, ...data }, update: data });
      else await tx.appearance.deleteMany({ where: { id } });
      return prior?.image;
    });
    if (old) await discardImage(old);
  } catch (error) {
    await discardImage(image);
    throw error;
  }
}
