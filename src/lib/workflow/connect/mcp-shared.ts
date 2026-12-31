// MCP Server 的表单与展示类型，页面与服务端共用（只能放客户端可引用的内容）
import type { StatusMeta } from "@/lib/labels";
import type { ConnectionAuthKind } from "./connections-shared";
import type { ReferenceCounts } from "./references-shared";

export type McpTransportKind = "http" | "sse";
export const MCP_TRANSPORT_LABELS: Record<McpTransportKind, string> = { http: "Streamable HTTP", sse: "SSE（旧版）" };

export const MCP_EFFECTS = ["READ", "WRITE"] as const;
export type McpEffect = (typeof MCP_EFFECTS)[number];
export const MCP_EFFECT_LABELS: Record<McpEffect, string> = { READ: "只读", WRITE: "写入" };

export type McpServerStatus = "enabled" | "disabled" | "auth_failed" | "test_failed" | "untested";
export const MCP_SERVER_STATUS: Record<McpServerStatus, StatusMeta> = {
  enabled: { label: "已启用", color: "green" },
  disabled: { label: "已停用", color: "gray" },
  auth_failed: { label: "鉴权失效", color: "red" },
  test_failed: { label: "连接失败", color: "orange" },
  untested: { label: "未测试", color: "gray" },
};

export type WorkflowMcpServerInput = {
  name: string;
  url: string;
  authKind: ConnectionAuthKind;
  /** HEADER 的请求头名称，或 BASIC 的用户名 */
  authName: string;
  /** 编辑时留空表示沿用原凭据 */
  secret: string;
  allowPrivateNetwork: boolean;
};

/** 名称、描述与参数由对方提供，只能按纯文本展示 */
export type WorkflowMcpToolView = {
  id: string;
  name: string;
  description: string | null;
  /** 顶层参数，必填的在前 */
  params: { name: string; required: boolean }[];
  schemaHash: string;
  enabled: boolean;
  effect: McpEffect;
  /** 对方已不再提供 */
  missing: boolean;
};

export type WorkflowMcpServerView = Omit<WorkflowMcpServerInput, "secret"> & {
  id: string;
  enabled: boolean;
  status: McpServerStatus;
  /** 「已配置」加末 4 位；没有凭据时为 null */
  secretMask: string | null;
  protocolVersion: string | null;
  lastError: string | null;
  tools: WorkflowMcpToolView[];
  usedBy: ReferenceCounts;
};

export type McpTestResult =
  | {
      ok: true;
      durationMs: number;
      protocolVersion: string;
      transport: McpTransportKind;
      toolCount: number;
      added: number;
      /** 定义有变化，已停用等待重新确认 */
      changed: number;
      missing: number;
      /** 对方自称只读的工具，只给管理员参考，不影响读写标注 */
      readOnlyHints: string[];
      skipped: number;
      complete: boolean;
    }
  | { ok: false; durationMs: number; error: string };
