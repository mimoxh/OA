import { permanentRedirect, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { loadAiSettings } from "@/lib/ai/admin";
import { loadMcpSettings } from "@/lib/ai/mcp";
import { loadCapabilitySettings } from "@/lib/ai/model-registry";
import { loadTrustSettings } from "@/lib/ai/actions/trust";
import { TRUST_SETTINGS_HREF } from "@/lib/inbox/shared";
import { hasPermission } from "@/lib/permissions";
import { AI_SERVICES_LABEL, AI_SERVICES_URL, aiServiceTab, canOpenAiSettings, legacyAgentsTabTarget } from "@/lib/bots/settings-shared";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { TabsNav } from "@/components/ui/tabs";
import { AiProvidersTab, NewProviderButton } from "@/components/settings/ai-settings";
import { AiHermesTab, NewHermesConnectionButton } from "@/components/settings/ai-hermes";
import { AiMcpTab } from "@/components/settings/ai-mcp";
import { AiTrustTab } from "@/components/settings/ai-trust";

export const metadata = { title: AI_SERVICES_LABEL };

export default async function AiSettingsPage({ searchParams }: PageProps<"/settings/ai">) {
  const sp = await searchParams;
  // 旧「Agent」页签（含不带 tab 的旧地址）已并入「我的机器人」，重定向永久保留
  const tab = aiServiceTab(sp);
  if (!tab) permanentRedirect(legacyAgentsTabTarget(sp));
  const user = await requireUser();
  // 免确认只管本人使用 AI 助手，只有管理权限（settings:ai）的人没有这个页签
  const showTrust = hasPermission(user.permissions, "ai:use");
  if (!canOpenAiSettings(user.permissions) || (tab === "trust" && !showTrust)) redirect(`/forbidden?p=${encodeURIComponent("ai:use")}`);
  const [data, mcp, caps, trust] = await Promise.all([
    loadAiSettings(db, user),
    loadMcpSettings(db, user),
    tab === "providers" ? loadCapabilitySettings(db, user) : Promise.resolve(null),
    tab === "trust" ? loadTrustSettings(db, user.id) : Promise.resolve(null),
  ]);
  // 引导流程的一次性参数：?new= 直接打开对应的新建表单；then=agent 保存服务后到「我的机器人」新建 Agent 并预选它
  const autoNew = typeof sp.new === "string" ? sp.new : null;
  const backToAgent = sp.then === "agent";
  const action =
    tab === "hermes" ? (
      <NewHermesConnectionButton canManageShared={data.canManageShared} autoOpen={autoNew === "hermes"} backToAgent={backToAgent} />
    ) : tab === "providers" ? (
      <NewProviderButton canManageShared={data.canManageShared} autoOpen={autoNew === "provider"} backToAgent={backToAgent} />
    ) : null;

  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: AI_SERVICES_LABEL }]} actions={action} />
      <Page wide>
        <PageHeader
          icon="✨"
          title={AI_SERVICES_LABEL}
          description={trust ? "AI 替你操作前，从上到下看三层规则，命中就停。这里只影响你自己。" : "AI 助手使用的模型服务与 Hermes 连接。Hermes 作为「连接 + profile」管理：每个 profile 是自己的记忆、人设与密钥；也可以接入 OpenAI 兼容、Anthropic 或 Gemini 模型。助手本身在「我的机器人」中创建和管理。"}
        />
        <TabsNav
          items={[
            { href: "/settings/ai?tab=hermes", label: "Hermes 连接", count: data.hermesConnections.length },
            { href: AI_SERVICES_URL, label: "模型服务", count: data.personalProviders.length + data.systemProviders.length },
            { href: "/settings/ai?tab=mcp", label: "Hermes 接入", count: mcp.profiles.filter((p) => p.enabled).length },
            ...(showTrust ? [{ href: TRUST_SETTINGS_HREF, label: "权限与免确认" }] : []),
          ]}
        />
        {trust ? <AiTrustTab view={trust} /> : tab === "hermes" ? <AiHermesTab data={data} /> : tab === "mcp" ? <AiMcpTab data={mcp} /> : caps && <AiProvidersTab data={data} caps={caps} />}
      </Page>
    </>
  );
}
