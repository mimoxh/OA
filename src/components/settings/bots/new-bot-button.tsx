"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Bot, Plus, Server, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { useGuidedOpen } from "@/components/settings/ai-agent-guide";
import { NewAgentDialog } from "@/components/settings/ai-settings";
import { NewWebhookBotDialog } from "@/components/settings/webhook-bots";
import type { BotKind } from "@/lib/bots/bots-shared";
import type { AgentFormData } from "@/lib/bots/settings";
import { botSettingsHref } from "@/lib/bots/settings-shared";

const CHOICE: Record<BotKind, { icon: typeof Bot; title: string; description: string }> = {
  webhook: { icon: Bot, title: "Webhook 机器人", description: "把外部服务接成仅你可见的联系人" },
  ai: { icon: Sparkles, title: "AI Agent", description: "用模型服务或 Hermes 创建助手" },
  orca: { icon: Server, title: "Orca Bot", description: "接入你的节点，Bot 由 Orca 同步过来" },
};

/** 「新建机器人」：先选类型再填对应表单；只有一种可选时直接打开。kinds 已按权限与插件开关过滤 */
export function NewBotButton({
  kinds,
  agentForm,
  autoOpen,
  presetProviderId,
}: {
  kinds: BotKind[];
  agentForm: AgentFormData | null;
  /** 引导链接（?new=）直接打开的类型 */
  autoOpen: "webhook" | "ai" | null;
  presetProviderId: string | null;
}) {
  const router = useRouter();
  const { open, setOpen } = useGuidedOpen(autoOpen !== null);
  const [kind, setKind] = useState<BotKind | null>(autoOpen);
  const choose = (k: BotKind) => {
    if (k === "orca") return router.push(botSettingsHref({ kind: "orca" }));
    setKind(k);
    setOpen(true);
  };
  const button = (props: { onClick?: () => void; label: string }) => (
    <Button variant="primary" aria-label={props.label} onClick={props.onClick} data-new-bot>
      <Plus className="size-3.5" />
      <span>
        新建<span className="max-sm:hidden">机器人</span>
      </span>
    </Button>
  );
  return (
    <>
      {kinds.length === 1 ? (
        button({ label: `新建 ${CHOICE[kinds[0]].title}`, onClick: () => choose(kinds[0]) })
      ) : (
        <Menu>
          <MenuTrigger asChild>{button({ label: "新建机器人" })}</MenuTrigger>
          <MenuContent align="end" className="w-72">
            {kinds.map((k) => {
              const { icon: Icon, title, description } = CHOICE[k];
              return (
                <MenuItem key={k} className="h-auto items-start py-2" icon={<Icon className="mt-0.5" />} onSelect={() => choose(k)} data-new-bot-kind={k}>
                  <span className="min-w-0">
                    <span className="block font-medium">{title}</span>
                    <span className="block text-[12.5px] text-ink-3">{description}</span>
                  </span>
                </MenuItem>
              );
            })}
          </MenuContent>
        </Menu>
      )}
      <NewWebhookBotDialog open={open && kind === "webhook"} onOpenChange={setOpen} />
      {agentForm && <NewAgentDialog data={agentForm} open={open && kind === "ai"} onOpenChange={setOpen} presetProviderId={presetProviderId} />}
    </>
  );
}
