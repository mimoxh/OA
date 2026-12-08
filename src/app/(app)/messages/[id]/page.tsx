import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { getConversation } from "@/lib/im/queries";
import { listActiveBotStatusesForConversation } from "@/lib/im/webhook-bot-status";
import { getChatRunConfigContext } from "@/lib/im/webhook-run-config";
import { getMemberOptions } from "@/lib/oa/server";
import { ChatView } from "@/components/im/chat-view";
import { getAiChatContext } from "@/lib/ai/runtime";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { listProjectImOrcaMentions } from "@/lib/orca/virtual-user";

export default async function ChatPage({ params, searchParams }: PageProps<"/messages/[id]">) {
  const { id } = await params;
  const sp = await searchParams;
  const rawSeq = Number(typeof sp.seq === "string" ? sp.seq : "");
  const initialFocusSeq = Number.isInteger(rawSeq) && rawSeq > 0 ? rawSeq : null;
  const initialThreadRootId = typeof sp.thread === "string" && sp.thread.trim() ? sp.thread.trim() : null;
  const user = await requireUser();
  const res = await getConversation(user.id, id);
  if (!res) notFound();
  const orcaEnabled = await isOrcaPluginEnabled(db);
  const [memberOptions, runConfig, aiBots, orcaMentionItems] = await Promise.all([
    getMemberOptions({ botViewer: user }),
    getChatRunConfigContext(db, res.conversation.id, user.id),
    getAiChatContext(db, res.conversation.id, user.id),
    orcaEnabled && res.conversation.bizType === "project" && res.conversation.bizId
      ? listProjectImOrcaMentions(db, res.conversation.bizId)
      : Promise.resolve([]),
  ]);
  const peer = res.conversation.peerId ? memberOptions.find((m) => m.id === res.conversation.peerId) : null;
  const initialBotStatuses = listActiveBotStatusesForConversation(res.conversation.id);
  return (
    <ChatView
      key={res.conversation.id}
      initialConversation={res.conversation}
      initialMembers={res.members}
      initialBotStatuses={initialBotStatuses}
      initialFocusSeq={initialFocusSeq}
      initialThreadRootId={initialThreadRootId}
      me={{ id: user.id, name: user.name, avatarColor: user.avatarColor }}
      peerTitle={peer?.title ?? null}
      memberOptions={memberOptions}
      runConfig={runConfig}
      aiBots={aiBots}
      orcaEnabled={orcaEnabled}
      extraMentionItems={orcaMentionItems}
    />
  );
}
