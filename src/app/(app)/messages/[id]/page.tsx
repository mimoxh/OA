import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { getConversation } from "@/lib/im/queries";
import { listActiveBotStatusesForConversation } from "@/lib/bots/status";
import { getChatRunConfigContext } from "@/lib/im/webhook-run-config";
import { getMemberOptions } from "@/lib/oa/server";
import { ChatView } from "@/components/im/chat-view";
import { getAiChatContext } from "@/lib/ai/runtime";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { visibleBotStatuses } from "@/lib/orca/im-dm";
import { listProjectImOrcaMentions } from "@/lib/orca/virtual-user";
import { listAccessibleBoundProjects, listWritableSpacesForUser } from "@/lib/orca/service";
import { listConvertibleBoundProjectsForUser } from "@/lib/orca/session-chat";
import { OrcaBotChatView } from "@/components/orca/chat/orca-bot-chat-view";
import { listGroupAddableOrcaBots } from "@/lib/orca/group-branch";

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
  const [memberOptions, runConfig, aiBots, orcaMentionItems, orcaAddableBots] = await Promise.all([
    getMemberOptions({ botViewer: user }),
    getChatRunConfigContext(db, res.conversation.id, user.id),
    getAiChatContext(db, res.conversation.id, user.id),
    orcaEnabled && res.conversation.bizType === "project" && res.conversation.bizId
      ? listProjectImOrcaMentions(db, res.conversation.bizId)
      : Promise.resolve([]),
    // #14：普通群（非 Orca 原生群）才能拉入自己的私有 Bot
    orcaEnabled && res.conversation.type === "GROUP" && !res.conversation.orcaGroup
      ? listGroupAddableOrcaBots(db, user.id)
      : Promise.resolve([]),
  ]);
  // Orca Bot 单聊：原生 Orca 会话视图替代 IM ChatView
  if (res.conversation.orca) {
    const [boundProjects, convertibleProjects, writableSpaces] = await Promise.all([
      listAccessibleBoundProjects(db, user),
      listConvertibleBoundProjectsForUser(db, user),
      listWritableSpacesForUser(db, user),
    ]);
    const projects = boundProjects.map((p) => ({ id: p.projectId, code: p.code, name: p.name }));
    return (
      <OrcaBotChatView
        key={res.conversation.id}
        conversation={res.conversation}
        botId={res.conversation.orca.botId}
        initialTopicId={typeof sp.topic === "string" && sp.topic.trim() ? sp.topic.trim() : null}
        initialItemUid={typeof sp.item === "string" && sp.item.trim() ? sp.item.trim() : null}
        options={{ projects, convertibleProjects, writableSpaces }}
        me={{ id: user.id, name: user.name, avatarColor: user.avatarColor }}
        grantMembers={res.conversation.orca.isOwner ? memberOptions.filter((m) => !m.isBot) : undefined}
      />
    );
  }
  const peer = res.conversation.peerId ? memberOptions.find((m) => m.id === res.conversation.peerId) : null;
  const initialBotStatuses = await visibleBotStatuses(db, user.id, listActiveBotStatusesForConversation(res.conversation.id));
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
      orcaAddableBots={orcaAddableBots}
    />
  );
}
