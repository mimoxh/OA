import { Blocks, Workflow } from "lucide-react";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { TabsNav } from "@/components/ui/tabs";
import { ConnectionList } from "@/components/settings/workflow/connection-list";
import { NewConnectionButton } from "@/components/settings/workflow/connection-form";
import { NewMcpServerButton } from "@/components/settings/workflow/mcp-form";
import { McpServerList } from "@/components/settings/workflow/mcp-list";
import { requirePermission } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { str } from "@/lib/search-params";
import { listWorkflowConnections } from "@/lib/workflow/connect/connections";
import { listWorkflowMcpServers } from "@/lib/workflow/connect/mcp-servers";

export const metadata = { title: "工作流连接" };

const TABS = [
  { key: "http", label: "HTTP 连接" },
  { key: "mcp", label: "MCP Server" },
  { key: "skills", label: "Skills" },
] as const;

const PATH = "/settings/workflow";

export default async function WorkflowSettingsPage({ searchParams }: PageProps<"/settings/workflow">) {
  const user = await requirePermission("workflow:manage");
  const requested = str((await searchParams).tab);
  const tab = TABS.find((t) => t.key === requested)?.key ?? "http";

  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "工作流连接" }]} actions={tab === "http" ? <NewConnectionButton /> : tab === "mcp" && <NewMcpServerButton />} />
      <Page wide>
        <PageHeader icon={<Workflow />} title="工作流连接" description="登记 AI 工作流可以访问的外部服务，流程只能使用这里已启用的连接" />
        <TabsNav className="mb-4" items={TABS.map((t) => ({ href: t.key === "http" ? PATH : `${PATH}?tab=${t.key}`, label: t.label, exact: t.key === "http" }))} />
        {tab === "http" && <ConnectionList connections={await listWorkflowConnections(db, user.id)} />}
        {tab === "mcp" && <McpServerList servers={await listWorkflowMcpServers(db, user.id)} />}
        {tab === "skills" && <EmptyState icon={<Blocks />} title="Skills 尚未开放" description="之后可以在这里管理流程复用的 Skill" />}
      </Page>
    </>
  );
}
