"use client";

/**
 * Orca Bot 授权管理对话框（v5 Module 4，仅 Bot 所有者可见入口）：
 * - 当前被授权人列表（头像 / 姓名 / 职位 / 授权日期 mono）+「撤销」（ConfirmButton）；
 * - 成员搜索选择（在职非机器人同事，排除所有者本人与已被授权人）+「授权」；
 * - 文案明确：被授权人可查看并使用该 Bot 的会话，仅所有者可授权。
 */
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, Loader2 } from "lucide-react";
import { grantOrcaBotAction, listOrcaBotGrantsAction, revokeOrcaBotGrantAction } from "@/app/(app)/orca/actions";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { MemberSelect } from "@/components/oa/member-picker";
import type { MemberOption } from "@/lib/oa/types";

type GrantRow = { userId: string; name: string; avatarColor: string | null; title: string | null; grantedAt: string | Date };

export function BotGrantDialog({
  botId,
  botName,
  ownerUserId,
  members,
  open,
  onOpenChange,
}: {
  botId: string;
  botName: string;
  ownerUserId: string | null;
  members: MemberOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const { run } = useAction();
  const [grants, setGrants] = useState<GrantRow[] | null>(null);
  const [pick, setPick] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const r = await run(() => listOrcaBotGrantsAction(botId), { refresh: false });
    if (r.ok) setGrants((r.data as GrantRow[]) ?? []);
  }, [botId, run]);

  useEffect(() => {
    if (!open) return;
    let dead = false;
    run(() => listOrcaBotGrantsAction(botId), { refresh: false }).then((r) => {
      if (!dead && r.ok) setGrants((r.data as GrantRow[]) ?? []);
    });
    return () => {
      dead = true;
    };
  }, [open, botId, run]);

  const granteeIds = new Set((grants ?? []).map((g) => g.userId));
  const candidates = members.filter((m) => m.id !== ownerUserId && !granteeIds.has(m.id));

  const grant = async () => {
    if (!pick) return;
    const r = await run(() => grantOrcaBotAction(botId, pick), { refresh: false });
    if (r.ok) {
      setPick(null);
      await reload();
      router.refresh();
    }
  };

  const revoke = async (userId: string) => {
    const r = await run(() => revokeOrcaBotGrantAction(botId, userId), { refresh: false });
    if (r.ok) {
      await reload();
      router.refresh();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" title={`授权管理 · ${botName}`} description="被授权人可以查看并使用这个 Bot 的会话并参与拍板；只有你可以授予或收回授权。">
        <div className="space-y-4 py-1" data-orca-grant-dialog>
          <div>
            <div className="mb-1.5 text-[12.5px] font-medium text-ink-2">已被授权的成员</div>
            {!grants && (
              <div className="flex items-center gap-2 py-3 text-[12.5px] text-ink-3">
                <Loader2 className="size-3.5 animate-spin" />
                正在加载…
              </div>
            )}
            {grants && grants.length === 0 && <div className="py-2 text-[12.5px] text-ink-4">尚未授权给任何成员</div>}
            {grants && grants.length > 0 && (
              <div className="divide-y divide-line rounded-[8px] border border-line">
                {grants.map((g) => (
                  <div key={g.userId} className="flex items-center gap-2.5 px-3 py-2">
                    <Avatar name={g.name} color={g.avatarColor} size={24} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-ink">{g.name}</div>
                      {g.title && <div className="truncate text-[11.5px] text-ink-3">{g.title}</div>}
                    </div>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">
                      {new Date(g.grantedAt).toLocaleDateString("zh-CN")}
                    </span>
                    <ConfirmButton
                      size="xs"
                      variant="ghost"
                      danger
                      title="撤销授权"
                      description={`撤销后 ${g.name} 将无法再查看或使用该 Bot 的会话。`}
                      confirmText="撤销"
                      onConfirm={() => revoke(g.userId)}
                    >
                      撤销
                    </ConfirmButton>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div>
            <div className="mb-1.5 text-[12.5px] font-medium text-ink-2">授权给新成员</div>
            <div className="flex items-center gap-2">
              <MemberSelect members={candidates} value={pick} onChange={setPick} placeholder="搜索并选择成员" className="min-w-0 flex-1" />
              <Button variant="primary" size="md" disabled={!pick} onClick={() => void grant()} data-orca-grant-submit>
                <KeyRound className="size-3.5" />
                授权
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
