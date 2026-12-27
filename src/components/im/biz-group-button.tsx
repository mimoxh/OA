"use client";

import { useRouter } from "next/navigation";
import { MessagesSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAction } from "@/components/ui/use-action";
import { BIZ_META } from "@/lib/im/biz-meta";
import type { BizType } from "@/lib/im/types";
import { openBizGroup } from "@/app/(app)/messages/actions";

type BizGroupProps = { bizType: BizType; bizId: string; existingConversationId?: string | null; onAfterNavigate?: () => void };

/** 进入业务群，还没有就先创建；按钮和菜单项共用 */
export function useBizGroup({ bizType, bizId, existingConversationId, onAfterNavigate }: BizGroupProps) {
  const router = useRouter();
  const { run, pending } = useAction();
  const open = () =>
    void run(() => openBizGroup({ bizType, bizId }), {
      refresh: false,
      onSuccess: (res) => {
        onAfterNavigate?.();
        router.push(`/messages/${res.conversationId}`);
      },
    });
  return { label: `${existingConversationId ? "进入" : "创建"}${BIZ_META[bizType].groupLabel}`, pending, open };
}

export function BizGroupButton({
  size = "sm",
  variant = "default",
  ...biz
}: BizGroupProps & {
  size?: "xs" | "sm" | "md";
  variant?: "default" | "primary" | "ghost";
}) {
  const { label, pending, open } = useBizGroup(biz);
  return (
    <Button size={size} variant={variant} loading={pending} onClick={open}>
      <MessagesSquare className="size-3.5" />
      {label}
    </Button>
  );
}
