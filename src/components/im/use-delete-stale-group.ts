"use client";

import { useAction } from "@/components/ui/use-action";
import { deleteStaleOrcaGroup } from "@/app/(app)/messages/actions";
import type { ConversationDTO } from "@/lib/im/types";
import { removeConversationLocal } from "./store";

/**
 * 已失效 Orca 原生群聊的删除入口（会话列表菜单、聊天页底栏、群设置三处共用同一套确认文案与动作）：
 * ConfirmButton / ConfirmDialog 的 props 直接展开即可。
 */
export function useDeleteStaleGroup(conv: ConversationDTO) {
  const { run } = useAction();
  return {
    title: "删除此群聊？",
    description: `将永久删除「${conv.name}」和里面的全部历史消息，无法恢复。Orca 里的 Bot 和会话不受影响。`,
    confirmText: "删除",
    danger: true,
    onConfirm: () =>
      run(() => deleteStaleOrcaGroup(conv.id), {
        refresh: false,
        success: "已删除群聊",
        onSuccess: () => removeConversationLocal(conv.id),
      }),
  };
}
