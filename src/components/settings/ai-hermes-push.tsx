"use client";

import { useState } from "react";
import { Megaphone } from "lucide-react";
import { BotPushDialog } from "@/components/settings/bots/push-panel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { McpProfileView } from "@/lib/ai/mcp";

/** 「Hermes 接入」profile 卡片上的状态徽标 */
export function PushStatusBadge({ push }: { push: McpProfileView["push"] }) {
  if (!push?.enabled) return <Badge color="gray">主动推送未开启</Badge>;
  return (
    <Badge color="purple" className="max-w-full truncate">
      <span className="truncate" data-push-status>
        主动推送已开启{push.defaultLabel ? ` · 默认：${push.defaultLabel}` : ""}
      </span>
    </Badge>
  );
}

/** profile 卡片上的「主动推送」入口：与机器人详情里的「主动消息」是同一个面板 */
export function HermesPushButton({ profile }: { profile: McpProfileView }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" onClick={() => setOpen(true)} data-push-open={profile.profileName}>
        <Megaphone className="size-3.5" />
        主动推送
      </Button>
      {open && <BotPushDialog name={profile.profileName} source={{ runtime: "hermes", profileId: profile.profileId }} onClose={() => setOpen(false)} />}
    </>
  );
}
