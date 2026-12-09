/** Orca v3 工作台 DTO 类型汇总（type-only：client 组件安全 import type，绝不 value-import server 模块）。 */
import type { loadOrcaOverview } from "@/lib/orca/v3/overview";
import type { listLogicalProjects, getLogicalProject } from "@/lib/orca/v3/projects-view";
import type { listV3Bots, getV3Bot } from "@/lib/orca/v3/bots-view";
import type { listV3Runs, listV3Workers, getV3Worker } from "@/lib/orca/v3/workers-view";
import type { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import type { loadV3Hosts } from "@/lib/orca/v3/hosts-view";
import type { getSessionDetail } from "@/lib/orca/service";

export type OrcaOverviewDTO = Awaited<ReturnType<typeof loadOrcaOverview>>;
export type OrcaAttentionItem = OrcaOverviewDTO["attention"][number];
export type OrcaActiveWorker = OrcaOverviewDTO["activeWorkers"][number];
export type OrcaActiveAgent = OrcaOverviewDTO["activeAgents"][number];
export type OrcaInstanceStrip = OrcaOverviewDTO["instances"][number];

export type LogicalProjectRow = Awaited<ReturnType<typeof listLogicalProjects>>[number];
export type LogicalProjectDetail = NonNullable<Awaited<ReturnType<typeof getLogicalProject>>>;
export type LogicalSetupRow = LogicalProjectDetail["setups"][number];
export type LogicalWorktreeRow = LogicalSetupRow["worktrees"][number];

export type BotRow = Awaited<ReturnType<typeof listV3Bots>>[number];
export type BotDetail = Awaited<ReturnType<typeof getV3Bot>>;
export type BotItemDTO = NonNullable<BotDetail>["itemsByStatus"][string] extends (infer T)[] ? T : never;

export type RunRow = Awaited<ReturnType<typeof listV3Runs>>[number];
export type WorkerRow = Awaited<ReturnType<typeof listV3Workers>>[number];
export type WorkerDetail = Awaited<ReturnType<typeof getV3Worker>>;

export type SessionListPage = Awaited<ReturnType<typeof listV3Sessions>>;
export type SessionRow = SessionListPage["items"][number];
export type SessionDetail = Awaited<ReturnType<typeof getSessionDetail>>;

export type HostsPayload = Awaited<ReturnType<typeof loadV3Hosts>>;
export type HostInstanceRow = HostsPayload["instances"][number];
export type PeerLinkRow = HostsPayload["peerLinks"][number];
