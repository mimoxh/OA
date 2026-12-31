// HTTP 连接的常量、表单类型与展示类型，页面与服务端共用（只能放客户端可引用的内容）
import type { StatusMeta } from "@/lib/labels";
import type { ReferenceCounts } from "./references-shared";

export const CONNECTION_NAME_MAX = 60;
export const CONNECTION_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type ConnectionMethod = (typeof CONNECTION_METHODS)[number];

export const CONNECTION_AUTH_KINDS = ["NONE", "BEARER", "HEADER", "BASIC"] as const;
export type ConnectionAuthKind = (typeof CONNECTION_AUTH_KINDS)[number];
export const CONNECTION_AUTH_LABELS: Record<ConnectionAuthKind, string> = {
  NONE: "无需认证",
  BEARER: "Bearer Token",
  HEADER: "自定义请求头",
  BASIC: "用户名与密码（Basic）",
};

export const CONNECTION_STATUS: Record<"enabled" | "disabled", StatusMeta> = {
  enabled: { label: "已启用", color: "green" },
  disabled: { label: "已停用", color: "gray" },
};

export type WorkflowConnectionInput = {
  name: string;
  baseUrl: string;
  authKind: ConnectionAuthKind;
  /** HEADER 的请求头名称，或 BASIC 的用户名 */
  authName: string;
  /** 编辑时留空表示沿用原凭据 */
  secret: string;
  allowPrivateNetwork: boolean;
  allowedMethods: ConnectionMethod[];
  /** 相对基础地址的路径前缀，按路径段匹配；"/" 表示不限 */
  allowedPathPrefixes: string[];
};

export type WorkflowConnectionView = Omit<WorkflowConnectionInput, "secret"> & {
  id: string;
  enabled: boolean;
  /** 「已配置」加末 4 位；没有凭据时为 null */
  secretMask: string | null;
  usedBy: ReferenceCounts;
};
