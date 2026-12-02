import { firstAdminPage, hasPermission } from "@/lib/permissions";

/** 手机「我的」页的入口列表。收件箱不在这里（入口在工作台，桌面在侧边栏；/inbox 路由本身保留） */
export type MeLink = { href: string; label: string; icon: "profile" | "webhooks" | "ai" | "admin" };

/** permissions 为多角色合并后的有效权限：机器人入口需要 webhook:use，AI 助手需要 ai:use，管理后台指向第一个有权限的后台页 */
export function meLinks({ permissions }: { permissions: readonly string[] }): MeLink[] {
  const links: MeLink[] = [{ href: "/settings/profile", label: "个人资料", icon: "profile" }];
  if (hasPermission(permissions, "webhook:use")) links.push({ href: "/settings/webhooks", label: "我的 Webhook 机器人", icon: "webhooks" });
  if (hasPermission(permissions, "ai:use")) links.push({ href: "/settings/ai", label: "AI 助手", icon: "ai" });
  const admin = firstAdminPage(permissions);
  if (admin) links.push({ href: admin, label: "管理后台", icon: "admin" });
  return links;
}
