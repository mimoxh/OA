import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { loadAiSettings } from "@/lib/ai/admin";
import { canManageSharedAi, canUseAi } from "@/lib/ai/visibility";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { TabsNav } from "@/components/ui/tabs";
import { AiAgentsTab, AiProvidersTab, NewAgentButton, NewProviderButton } from "@/components/settings/ai-settings";

export const metadata = { title: "AI 助手" };

export default async function AiSettingsPage({ searchParams }: PageProps<"/settings/ai">) {
  const user = await requireUser();
  if (!canUseAi(user) && !canManageSharedAi(user)) redirect(`/forbidden?p=${encodeURIComponent("ai:use")}`);
  const sp = await searchParams;
  const tab = sp.tab === "providers" ? "providers" : "agents";
  const data = await loadAiSettings(db, user);
  const formData = { providerOptions: data.providerOptions, canManageShared: data.canManageShared, roles: data.roles };
  const agentCount = data.myAgents.length + new Set([...data.sharedAgents, ...data.availableAgents].map((a) => a.id)).size;

  return (
    <>
      <TopBar
        crumbs={[{ label: "设置", href: "/settings" }, { label: "AI 助手" }]}
        mobileTitle="AI 助手"
        actions={tab === "providers" ? <NewProviderButton canManageShared={data.canManageShared} /> : <NewAgentButton data={formData} />}
      />
      <Page wide>
        <PageHeader
          icon="✨"
          title="AI 助手"
          description="接入 Hermes Agent 或 OpenAI 兼容模型，创建可在 IM 中对话的内置 AI Agent。Agent 使用工具时只能看到提问人自己有权查看的数据。"
        />
        <TabsNav
          items={[
            { href: "/settings/ai", label: "Agent", exact: true, count: agentCount },
            { href: "/settings/ai?tab=providers", label: "模型服务", count: data.personalProviders.length + data.systemProviders.length },
          ]}
        />
        {tab === "providers" ? <AiProvidersTab data={data} /> : <AiAgentsTab data={data} />}
      </Page>
    </>
  );
}
