// HTTP 连接、MCP Server、外部数据库与 Skill 的引用，页面与服务端共用（只能放客户端可引用的内容）

export type ReferenceKind = "connection" | "mcp_server" | "database" | "skill";

/** 流程里哪一处在用；历史版本不算 */
export type ReferencePlace = "draft" | "pending" | "published" | "run";
export const REFERENCE_PLACE_LABELS: Record<ReferencePlace, string> = { draft: "草稿", pending: "待审版本", published: "生效版本", run: "未结束的运行" };

/** 都为 0 才能删除。skills 只统计最新修订在用的 Skill */
export type ReferenceCounts = { workflows: number; skills: number };

export type WorkflowReferences = {
  /** 查看人能打开的流程 */
  workflows: { id: string; name: string; places: ReferencePlace[] }[];
  /** 查看人无权查看的流程数 */
  hidden: number;
  skills: { id: string; name: string }[];
};
