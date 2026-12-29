import { AI_SERVICES_LABEL, AI_SERVICES_URL, BOT_SETTINGS_LABEL, BOT_SETTINGS_PATH, canOpenAiSettings } from "@/lib/bots/settings-shared";
import { firstAdminPage } from "@/lib/permissions";
import { UPDATE_PAGE } from "@/lib/update/shared";

/** 手机「我的」页的入口列表。收件箱不在这里（入口在工作台，桌面在侧边栏；/inbox 路由本身保留） */
export type MeLink = { href: string; label: string; icon: "profile" | "bots" | "ai" | "admin" | "update" };

/** permissions 为多角色合并后的有效权限：bots = 能打开「我的机器人」（canOpenBotSettings）；管理后台指向第一个有权限的后台页。手机上没有设置侧栏，有新版本时直接给出入口（updateAvailable 已按权限判断） */
export function meLinks({ permissions, bots, updateAvailable = false }: { permissions: readonly string[]; bots: boolean; updateAvailable?: boolean }): MeLink[] {
  const links: MeLink[] = [{ href: "/settings/profile", label: "个人资料", icon: "profile" }];
  if (bots) links.push({ href: BOT_SETTINGS_PATH, label: BOT_SETTINGS_LABEL, icon: "bots" });
  if (canOpenAiSettings(permissions)) links.push({ href: AI_SERVICES_URL, label: AI_SERVICES_LABEL, icon: "ai" });
  const admin = firstAdminPage(permissions);
  if (admin) links.push({ href: admin, label: "管理后台", icon: "admin" });
  if (updateAvailable) links.push({ href: UPDATE_PAGE, label: "OA 有新版本", icon: "update" });
  return links;
}
