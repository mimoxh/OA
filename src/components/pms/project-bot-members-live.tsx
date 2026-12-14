"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { subscribeRealtime } from "@/components/realtime/provider";
import { ORCA_PROJECT_BOTS_EVENT } from "@/lib/orca/project-bot-members-shared";

/** 项目成员页实时刷新：本项目 Bot 成员变动 / 授权被收回时立刻重取服务端数据 */
export function ProjectBotMembersLive({ projectId }: { projectId: string }) {
  const router = useRouter();
  useEffect(() => {
    return subscribeRealtime((event) => {
      const e = event as { type?: string; projectId?: string };
      if (e.type === ORCA_PROJECT_BOTS_EVENT && e.projectId === projectId) router.refresh();
      if (e.type === "orca.bot.revoked") router.refresh();
    });
  }, [projectId, router]);
  return null;
}
