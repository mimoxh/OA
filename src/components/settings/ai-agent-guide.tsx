"use client";

import { useEffect, useState } from "react";
import { Bot, Plus, Server } from "lucide-react";
import { LinkButton } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { AI_PERSONAL_AGENT_PROVIDER_HINT } from "@/lib/ai/shared";
import { botSettingsHref } from "@/lib/bots/settings-shared";

/** 引导链接：切到对应页签并直接打开新建表单；then=agent 表示保存后回到「新建 Agent」 */
export const GUIDE_ADD_PROVIDER_URL = "/settings/ai?tab=providers&new=provider&then=agent";
export const GUIDE_ADD_HERMES_URL = "/settings/ai?tab=hermes&new=hermes&then=agent";

/** 服务添加好后到「我的机器人」并打开「新建 Agent」，预选刚添加的服务 */
export const agentDraftUrl = (provider: string) => botSettingsHref({ create: "ai", provider });

const GUIDE_PARAMS = ["new", "then", "provider"];

/**
 * 引导链接（?new=…）打开的新建表单：首帧直接打开，并把一次性参数从地址栏去掉（刷新 / 返回时不再自动弹出）。
 * guided：从「去添加个人模型服务」进入，保存后应回到「新建 Agent」；手动关闭后失效。
 */
export function useGuidedOpen(autoOpen = false, backToAgent = false) {
  const [open, setOpenState] = useState(autoOpen);
  const [guided, setGuided] = useState(autoOpen && backToAgent);
  useEffect(() => {
    if (!autoOpen) return;
    const url = new URL(window.location.href);
    for (const k of GUIDE_PARAMS) url.searchParams.delete(k);
    window.history.replaceState(null, "", url.pathname + url.search);
  }, [autoOpen]);
  const setOpen = (o: boolean) => {
    setOpenState(o);
    if (!o) setGuided(false);
  };
  return { open, setOpen, guided };
}

/** 没有可选模型服务时的引导卡片（新建 Agent 弹窗、「我的 Agent」空状态、存量助手换绑共用） */
export function AgentProviderGuide({ canManageShared, compact, className }: { canManageShared: boolean; compact?: boolean; className?: string }) {
  return (
    <div
      className={cn("rounded-lg border border-dashed border-line-strong bg-sidebar text-center", compact ? "p-3" : "px-4 py-6 sm:px-6", className)}
      data-agent-provider-guide
    >
      {!compact && (
        <span className="mx-auto mb-2 flex size-10 items-center justify-center rounded-full bg-canvas text-ink-2 shadow-card">
          <Server className="size-5" />
        </span>
      )}
      <div className="text-sm font-medium text-ink">{canManageShared ? "还没有可用的模型服务" : "还没有个人模型服务"}</div>
      <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-ink-2">
        {canManageShared
          ? "先添加系统级或个人模型服务（OpenAI 兼容、Anthropic、Gemini），或接入 Hermes 连接，再回来创建 Agent。"
          : `${AI_PERSONAL_AGENT_PROVIDER_HINT}。添加后即可回来创建仅你可见的助手，API Key 加密保存、仅你本人可用。`}
      </p>
      <div className="mt-3 flex flex-col items-stretch justify-center gap-2 sm:flex-row sm:items-center">
        <LinkButton variant="primary" href={GUIDE_ADD_PROVIDER_URL} data-guide-add-provider>
          <Plus className="size-3.5" />
          {canManageShared ? "去添加模型服务" : "去添加个人模型服务"}
        </LinkButton>
        <LinkButton variant="ghost" href={GUIDE_ADD_HERMES_URL} data-guide-add-hermes>
          <Bot className="size-3.5" />
          {canManageShared ? "添加 Hermes 连接" : "添加个人 Hermes 连接"}
        </LinkButton>
      </div>
    </div>
  );
}
