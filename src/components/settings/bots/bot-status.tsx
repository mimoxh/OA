import { Badge } from "@/components/ui/badge";
import type { BotEntry } from "@/lib/bots/settings-shared";

/** 圆点 + 文字：Webhook / AI 看启停，Orca Bot 看所在主机是否在线 */
export function BotStatus({ entry }: { entry: BotEntry }) {
  if (entry.kind === "orca") return <Badge color={entry.orca.online ? "green" : "gray"}>{entry.orca.online ? "在线" : "离线"}</Badge>;
  return <Badge color={entry.enabled ? "green" : "gray"}>{entry.enabled ? "已启用" : "已停用"}</Badge>;
}
