"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { can } from "@/lib/auth/dal";
import { canAccessProject } from "@/lib/auth/scope-guard";
import { isRailOrderId, isRailPinKey, parseRailPins, RAIL_ORDER_MAX, railPinProjectId } from "@/lib/nav";
import { canonicalizeTabUrl, decodeRailWebPin, encodeRailWebPin, parseHttpUrl, RAIL_WEB_PIN_MAX } from "@/lib/browser/url";
import { parseInput } from "@/lib/oa/validate";

const pinKeySchema = z.custom<string>((v) => isRailPinKey(v), "要固定的入口不存在");
const orderSchema = z.array(z.custom<string>((v) => isRailOrderId(v), "排序数据不正确")).max(RAIL_ORDER_MAX, "排序数据不正确");
const webPinSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  title: z.string().trim().max(120).optional().nullable(),
  faviconUrl: z.string().trim().max(512).optional().nullable(),
  pinned: z.boolean(),
});

/** 把应用或项目固定到 / 移出左侧导航栏 */
export async function setRailPin(key: string, pinned: boolean) {
  return runAction(null, async (user) => {
    const k = parseInput(pinKeySchema, key);
    const projectId = railPinProjectId(k);
    if (projectId && pinned) {
      if (!can(user, "pms:view")) throw new Error("没有项目管理的访问权限");
      if (!(await canAccessProject(db, user, projectId))) throw new Error("项目不存在");
    }
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { railPins: true } });
    const pins = parseRailPins(u.railPins).filter((p) => p !== k);
    if (pinned) pins.push(k);
    await db.user.update({ where: { id: user.id }, data: { railPins: JSON.stringify(pins) } });
    revalidatePath("/", "layout");
  });
}

/** 保存左侧导航栏图标的拖拽排序（客户端已即时生效，因此不刷新页面） */
export async function setRailOrder(ids: string[]) {
  return runAction(null, async (user) => {
    const order = [...new Set(parseInput(orderSchema, ids))];
    await db.user.update({ where: { id: user.id }, data: { railOrder: JSON.stringify(order) } });
  });
}

/** 固定或取消固定网页书签到左侧导航栏（复用 User.railPins 零 SQL 迁移，按归一化 URL 去重） */
export async function setRailWebPin(input: z.input<typeof webPinSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(webPinSchema, input);
    const parsed = parseHttpUrl(v.url);
    if (!parsed) throw new Error("请输入有效的 http 或 https 网页地址");
    const targetCanonical = canonicalizeTabUrl(parsed.toString());

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { railPins: true } });
    const existing = parseRailPins(u.railPins);
    const filtered = existing.filter((k) => {
      const decoded = decodeRailWebPin(k);
      return !decoded || decoded.canonicalUrl !== targetCanonical;
    });

    let pinKey: string | null = null;
    if (v.pinned) {
      const webCount = filtered.filter((k) => decodeRailWebPin(k) !== null).length;
      if (webCount >= RAIL_WEB_PIN_MAX) {
        throw new Error(`最多可固定 ${RAIL_WEB_PIN_MAX} 个常驻网页书签`);
      }
      pinKey = encodeRailWebPin({ url: parsed.toString(), title: v.title, faviconUrl: v.faviconUrl });
      if (!pinKey) throw new Error("该网页地址过长，无法固定到侧边栏");
      filtered.push(pinKey);
    }

    await db.user.update({ where: { id: user.id }, data: { railPins: JSON.stringify(filtered) } });
    revalidatePath("/", "layout");
    return { pinned: v.pinned, pinKey, canonicalUrl: targetCanonical };
  });
}
