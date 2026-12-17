import { permanentRedirect } from "next/navigation";
import { botSettingsHref } from "@/lib/bots/settings-shared";

/** 旧地址，永久保留：Webhook 机器人已并入「设置 → 我的机器人」 */
export default function WebhooksPage() {
  permanentRedirect(botSettingsHref({ kind: "webhook" }));
}
