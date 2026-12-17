/** Orca v3/v4 工作台 DTO 类型汇总（type-only：client 组件安全 import type，绝不 value-import server 模块）。 */
import type { loadOrcaOverview } from "@/lib/orca/v3/overview";
import type { listLogicalProjects, getLogicalProject } from "@/lib/orca/v3/projects-view";
import type { listV3Bots, getV3Bot } from "@/lib/orca/v3/bots-view";
import type { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import type { loadOrcaUsage } from "@/lib/orca/v3/usage-view";
import type { listBotChats } from "@/lib/orca/v3/chats-view";
import type { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";

export type OrcaOverviewDTO = Awaited<ReturnType<typeof loadOrcaOverview>>;
export type OrcaAttentionItem = OrcaOverviewDTO["attention"][number];

export type LogicalProjectRow = Awaited<ReturnType<typeof listLogicalProjects>>[number];
export type LogicalProjectDetail = NonNullable<Awaited<ReturnType<typeof getLogicalProject>>>;
export type LogicalSetupRow = LogicalProjectDetail["setups"][number];
export type LogicalWorktreeRow = LogicalSetupRow["worktrees"][number];

export type BotRow = Awaited<ReturnType<typeof listV3Bots>>[number];
export type BotDetail = Awaited<ReturnType<typeof getV3Bot>>;

export type SessionListPage = Awaited<ReturnType<typeof listV3Sessions>>;

export type OrcaUsageDTO = Awaited<ReturnType<typeof loadOrcaUsage>>;
export type BotChatsGroupDTO = Awaited<ReturnType<typeof listBotChats>>;
export type LogicalProjectTasksDTO = Awaited<ReturnType<typeof loadLogicalProjectTasks>>;
