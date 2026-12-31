import { Workflow } from "lucide-react";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { TabsNav } from "@/components/ui/tabs";
import { ConnectionList } from "@/components/settings/workflow/connection-list";
import { NewConnectionButton } from "@/components/settings/workflow/connection-form";
import { NewDatabaseButton } from "@/components/settings/workflow/databases-form";
import { DatabaseList } from "@/components/settings/workflow/databases-list";
import { NewMcpServerButton } from "@/components/settings/workflow/mcp-form";
import { McpServerList } from "@/components/settings/workflow/mcp-list";
import { NewSkillButton } from "@/components/settings/workflow/skill-form";
import { SkillList } from "@/components/settings/workflow/skill-list";
import { requirePermission } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { str } from "@/lib/search-params";
import { listWorkflowConnections } from "@/lib/workflow/connect/connections";
import { listWorkflowDatabases } from "@/lib/workflow/connect/databases";
import { listWorkflowMcpServers } from "@/lib/workflow/connect/mcp-servers";
import { listWorkflowSkills, workflowSkillOptions } from "@/lib/workflow/connect/skills";

export const metadata = { title: "工作流设置" };

const TABS = [
  { key: "http", label: "HTTP 连接" },
  { key: "mcp", label: "MCP Server" },
  { key: "databases", label: "外部数据库" },
  { key: "skills", label: "Skills" },
] as const;

const PATH = "/settings/workflow";

export default async function WorkflowSettingsPage({ searchParams }: PageProps<"/settings/workflow">) {
  const user = await requirePermission("workflow:manage");
  const requested = str((await searchParams).tab);
  const tab = TABS.find((t) => t.key === requested)?.key ?? "http";
  const skillOptions = tab === "skills" ? await workflowSkillOptions(db, user.id) : null;

  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "工作流设置" }]} actions={skillOptions ? <NewSkillButton options={skillOptions} /> : tab === "mcp" ? <NewMcpServerButton /> : tab === "databases" ? <NewDatabaseButton /> : <NewConnectionButton />} />
      <Page wide>
        <PageHeader icon={<Workflow />} title="工作流设置" description="登记工作流可以访问的外部服务、数据库与可复用的 Skill，流程只能使用这里已启用的" />
        <TabsNav className="mb-4" items={TABS.map((t) => ({ href: t.key === "http" ? PATH : `${PATH}?tab=${t.key}`, label: t.label, exact: t.key === "http" }))} />
        {tab === "http" && <ConnectionList connections={await listWorkflowConnections(db, user.id)} />}
        {tab === "mcp" && <McpServerList servers={await listWorkflowMcpServers(db, user.id)} />}
        {tab === "databases" && <DatabaseList databases={await listWorkflowDatabases(db, user.id)} />}
        {skillOptions && <SkillList skills={await listWorkflowSkills(db, user.id)} options={skillOptions} />}
      </Page>
    </>
  );
}
