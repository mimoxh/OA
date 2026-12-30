"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Bot, Settings2, Star } from "lucide-react";
import { setProjectBotAllowImAction, setProjectBotsAction } from "@/app/(app)/orca/actions";
import { BOT_ROLE_META, type ProjectOrcaSummaryDTO } from "@/lib/orca/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/input";
import { SpotlightSurface } from "@/components/ui/spotlight";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";

function Dot({ color }: { color: "green" | "gray" }) {
  return <span className={`inline-block size-[7px] shrink-0 rounded-full ${color === "green" ? "bg-[var(--dot-teal)]" : "bg-[var(--dot-gray)]"}`} />;
}

export function ManageProjectBotsDialog({
  projectId,
  summary,
}: {
  projectId: string;
  summary: ProjectOrcaSummaryDTO;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const allBots = summary.availableBots ?? [];
  const [picked, setPicked] = useState<string[]>([]);
  const [primaryBotId, setPrimaryBotId] = useState<string | null>(null);

  const init = () => {
    setPicked(summary.bots.map((b) => b.bot.id));
    setPrimaryBotId(summary.bots.find((b) => b.isPrimary)?.bot.id ?? summary.bots[0]?.bot.id ?? null);
  };

  const toggle = (id: string) => {
    setPicked((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((x) => x !== id);
        if (primaryBotId === id) setPrimaryBotId(next[0] ?? null);
        return next;
      }
      const next = [...prev, id];
      if (!primaryBotId) setPrimaryBotId(id);
      return next;
    });
  };

  const save = () =>
    run(() => setProjectBotsAction({ projectId, botIds: picked, primaryBotId }), {
      success: "已更新项目专职 Bot 团队",
      onSuccess: () => {
        setOpen(false);
        router.refresh();
      },
    });

  return (
    <Dialog open={open} onOpenChange={(next) => { setOpen(next); if (next) init(); }}>
      <DialogTrigger asChild>
        <Button size="xs" variant="default" data-project-orca-manage-bots>
          <Settings2 className="size-3" />
          管理专职 Bot
        </Button>
      </DialogTrigger>
      <DialogContent
        size="md"
        title="装配本项目 Orca 专职 Bot 团队"
        description="勾选需要服务本项目的专职 Bot，并可指定一位默认主责编排 Bot。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} onClick={save}>保存团队</Button>
          </>
        }
      >
        {allBots.length === 0 ? (
          <div className="py-6 text-center text-[13px] text-ink-3">尚未同步到可用的 Orca 专职 Bot。</div>
        ) : (
          <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line" data-form-value={primaryBotId ?? ""}>
            {allBots.map((b) => {
              const checked = picked.includes(b.id);
              const isPrimary = checked && primaryBotId === b.id;
              return (
                <div key={b.id} className="oa-row-hover flex items-start gap-3 px-3 py-2.5">
                  <input type="checkbox" className="mt-1 size-4 accent-brand" checked={checked} onChange={() => toggle(b.id)} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-medium text-ink">{b.name}</span>
                      <span className="text-[11.5px] text-ink-3">{BOT_ROLE_META[b.roleTag].label}</span>
                      <span className="text-[11.5px] text-ink-4">{b.hostName}</span>
                    </div>
                    {b.specialty && <p className="mt-0.5 line-clamp-2 text-[12px] text-ink-3">{b.specialty}</p>}
                  </div>
                  {checked && (
                    <button
                      type="button"
                      onClick={() => setPrimaryBotId(b.id)}
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 rounded-[6px] border px-2 py-1 text-[11.5px] transition-colors duration-instant",
                        isPrimary ? "border-brand bg-brand text-white" : "border-line text-ink-3 hover:text-ink",
                      )}
                    >
                      <Star className={cn("size-3", isPrimary && "fill-current")} />
                      {isPrimary ? "主责" : "设主责"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** 专职 Bot 团队卡片网格（dot+text 状态，无糖果色胶囊）。 */
export function BotTeamGrid({ projectId, summary }: { projectId: string; summary: ProjectOrcaSummaryDTO }) {
  const router = useRouter();
  const { run: runToggleIm, pending: imPending } = useAction();

  if (summary.bots.length === 0) {
    return (
      <div className="rounded-[10px] border border-dashed border-line-strong py-8 text-center text-[13px] text-ink-3">
        尚未为本项目装配 Orca 专职 Bot。
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2" data-project-orca-bots>
      {summary.bots.map((item) => {
        const roleMeta = BOT_ROLE_META[item.bot.roleTag];
        return (
          <SpotlightSurface key={item.id} className="rounded-[10px] border border-line bg-canvas p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Bot className="size-4 text-ink-3" />
              <span className="text-[14.5px] font-semibold text-ink">{item.bot.name}</span>
              {item.isPrimary && (
                <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-2">
                  <Star className="size-2.5 fill-current text-[var(--dot-violet)]" />
                  默认主责编排
                </span>
              )}
              <span className="text-[11.5px] text-ink-3">{roleMeta.label}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[12px] text-ink-3">
              <span>主机：{item.bot.hostName}</span>
              {item.bot.agent && <span className="font-mono">{item.bot.agent}</span>}
              <span className="inline-flex items-center gap-1">
                <Dot color={item.bot.paused ? "gray" : "green"} />
                {item.bot.paused ? "已暂停" : "就绪"}
              </span>
              {item.allowProjectIm && <span className="text-ink-3">已接入项目群 @对话</span>}
            </div>
            {item.bot.specialty && <p className="mt-2 text-[13px] leading-relaxed text-ink-2">{item.bot.specialty}</p>}
            {summary.canManage && (
              <div className="mt-3 flex items-center justify-between border-t border-line pt-2.5 text-[12px] text-ink-3">
                <span>项目业务群 @对话（独立话题）</span>
                <Checkbox
                  checked={item.allowProjectIm}
                  disabled={imPending}
                  onChange={(e) =>
                    runToggleIm(
                      () => setProjectBotAllowImAction({ projectId, botId: item.bot.id, allowProjectIm: e.target.checked }),
                      {
                        success: e.target.checked ? `已开启 @${item.bot.name} 项目群独立话题对话` : `已关闭 @${item.bot.name} 项目群对话`,
                        onSuccess: () => router.refresh(),
                      },
                    )
                  }
                  label={item.allowProjectIm ? "已开启" : "已关闭"}
                />
              </div>
            )}
          </SpotlightSurface>
        );
      })}
    </div>
  );
}
