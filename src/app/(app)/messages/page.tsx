import { redirect } from "next/navigation";
import { MessageCircle } from "lucide-react";
import { requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { resolveMessagesRedirect } from "@/lib/im/messages-nav";
import { EmptyState } from "@/components/ui/page";

const str = (v: string | string[] | undefined) => (typeof v === "string" && v.trim() ? v.trim() : null);

export default async function MessagesPage({ searchParams }: PageProps<"/messages">) {
  const sp = await searchParams;
  const user = await requireUser();
  // ?to=<userId> / ?orcaBot=<botId>：解析失败一律回落空态，不暴露目标是否存在
  const resolved = await resolveMessagesRedirect(db, user, { to: str(sp.to), orcaBot: str(sp.orcaBot), topic: str(sp.topic), item: str(sp.item) });
  if (resolved) {
    const params = new URLSearchParams();
    if (resolved.topic) params.set("topic", resolved.topic);
    if (resolved.item) params.set("item", resolved.item);
    const qs = params.toString();
    redirect(`/messages/${resolved.conversationId}${qs ? `?${qs}` : ""}`);
  }
  return (
    <div className="flex min-h-app items-center justify-center p-6">
      <div className="w-full max-w-md">
        <EmptyState icon={<MessageCircle />} title="选择一个会话开始聊天" description="从左侧列表选择会话，或在通讯录中向同事发起新会话。" />
      </div>
    </div>
  );
}
