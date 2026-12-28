import { requireUser } from "@/lib/auth/dal";
import { getMemberOptions } from "@/lib/oa/server";
import { ContextPanel } from "@/components/shell/context-panel";
import { ConversationList, NewChatMenu } from "@/components/im/conversation-list";
import { MESSAGE_LIST_PANEL } from "@/components/im/list-panel";
import { MessagesShell } from "@/components/im/messages-shell";

export default async function MessagesLayout({ children }: LayoutProps<"/messages">) {
  const user = await requireUser();
  const members = await getMemberOptions({ botViewer: user });
  return (
    <MessagesShell
      panel={
        <ContextPanel title="消息" resize={MESSAGE_LIST_PANEL} actions={<NewChatMenu members={members} meId={user.id} />}>
          <ConversationList />
        </ContextPanel>
      }
    >
      {children}
    </MessagesShell>
  );
}
