import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { loadAiSettings } from "@/lib/ai/admin";
import { loadMcpSettings } from "@/lib/ai/mcp";
import { loadProactiveSummaries } from "@/lib/ai/agent-proactive";
import { loadCapabilitySettings } from "@/lib/ai/model-registry";
import { canManageSharedAi, canUseAi } from "@/lib/ai/visibility";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { TabsNav } from "@/components/ui/tabs";
import { AiAgentsTab, AiProvidersTab, NewAgentButton, NewProviderButton } from "@/components/settings/ai-settings";
import { AiHermesTab, NewHermesConnectionButton } from "@/components/settings/ai-hermes";
import { AiMcpTab } from "@/components/settings/ai-mcp";

export const metadata = { title: "AI 助手" };

const TABS = ["agents", "hermes", "providers", "mcp"] as const;

export default async function AiSettingsPage({ searchParams }: PageProps<"/settings/ai">) {
  const user = await requireUser();
  if (!canUseAi(user) && !canManageSharedAi(user)) redirect(`/forbidden?p=${encodeURIComponent("ai:use")}`);
  const sp = await searchParams;
  const tab = TABS.find((t) => t === sp.tab) ?? "agents";
  const [data, mcp, caps] = await Promise.all([
    loadAiSettings(db, user),
    loadMcpSettings(db, user),
    tab === "providers" ? loadCapabilitySettings(db, user) : Promise.resolve(null),
  ]);
  const proactive =
    tab === "agents"
      ? await loadProactiveSummaries(
          db,
          user,
          [...data.myAgents, ...data.sharedAgents, ...data.availableAgents].map((a) => ({ id: a.id, manageable: a.manageable, providerKind: a.providerKind })),
        )
      : {};
  const formData = { providerOptions: data.providerOptions, canManageShared: data.canManageShared, roles: data.roles };
  const agentCount = data.myAgents.length + new Set([...data.sharedAgents, ...data.availableAgents].map((a) => a.id)).size;
  // 引导流程的一次性参数：?new= 直接打开对应的新建表单；then=agent 保存服务后回到「新建 Agent」并预选 provider
  const autoNew = typeof sp.new === "string" ? sp.new : null;
  const backToAgent = sp.then === "agent";
  const action =
    tab === "agents" ? (
      <NewAgentButton data={formData} autoOpen={autoNew === "agent"} presetProviderId={typeof sp.provider === "string" ? sp.provider : null} />
    ) : tab === "hermes" ? (
      <NewHermesConnectionButton canManageShared={data.canManageShared} autoOpen={autoNew === "hermes"} backToAgent={backToAgent} />
    ) : tab === "providers" ? (
      <NewProviderButton canManageShared={data.canManageShared} autoOpen={autoNew === "provider"} backToAgent={backToAgent} />
    ) : null;

  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "AI 助手" }]} mobileTitle="AI 助手" actions={action} />
      <Page wide>
        <PageHeader
          icon="✨"
          title="AI 助手"
          description="Hermes 作为「连接 + profile」管理：每个 profile 是自己的记忆、人设与密钥。也可以接入 OpenAI 兼容、Anthropic 或 Gemini 模型。Agent 使用工具时只能看到提问人自己有权查看的数据。"
        />
        <TabsNav
          items={[
            { href: "/settings/ai", label: "Agent", exact: true, count: agentCount },
            { href: "/settings/ai?tab=hermes", label: "Hermes 连接", count: data.hermesConnections.length },
            { href: "/settings/ai?tab=providers", label: "模型服务", count: data.personalProviders.length + data.systemProviders.length },
            { href: "/settings/ai?tab=mcp", label: "Hermes 接入", count: mcp.profiles.filter((p) => p.enabled).length },
          ]}
        />
        {tab === "hermes" ? (
          <AiHermesTab data={data} />
        ) : tab === "providers" && caps ? (
          <AiProvidersTab data={data} caps={caps} />
        ) : tab === "mcp" ? (
          <AiMcpTab data={mcp} />
        ) : (
          <AiAgentsTab data={data} proactive={proactive} />
        )}
      </Page>
    </>
  );
}
