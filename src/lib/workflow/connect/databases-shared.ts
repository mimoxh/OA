// 外部数据库的常量、表单类型与展示类型，页面与服务端共用（只能放客户端可引用的内容）
import type { StatusMeta } from "@/lib/labels";
import type { ReferenceCounts } from "./references-shared";

export const DATABASE_KINDS = ["postgres", "mysql", "sqlite"] as const;
export type DatabaseKind = (typeof DATABASE_KINDS)[number];
/** 通过网络连接的数据库 */
export type DatabaseServerKind = Exclude<DatabaseKind, "sqlite">;
export const DATABASE_KIND_LABELS: Record<DatabaseKind, string> = { postgres: "PostgreSQL", mysql: "MySQL", sqlite: "SQLite 文件" };
export const DATABASE_DEFAULT_PORT: Record<DatabaseServerKind, number> = { postgres: 5432, mysql: 3306 };

export const DATABASE_TLS_MODES = ["VERIFY", "DISABLE"] as const;
export type DatabaseTlsMode = (typeof DATABASE_TLS_MODES)[number];
export const DATABASE_TLS_LABELS: Record<DatabaseTlsMode, string> = { VERIFY: "加密并校验证书", DISABLE: "不加密" };

export const DATABASE_ACCESS_MODES = ["READ_ONLY", "READ_WRITE"] as const;
export type DatabaseAccessMode = (typeof DATABASE_ACCESS_MODES)[number];
export const DATABASE_ACCESS_LABELS: Record<DatabaseAccessMode, string> = { READ_ONLY: "只读", READ_WRITE: "可写入" };

export type DatabaseStatus = "enabled" | "disabled" | "test_failed" | "untested";
export const DATABASE_STATUS: Record<DatabaseStatus, StatusMeta> = {
  enabled: { label: "已启用", color: "green" },
  disabled: { label: "已停用", color: "gray" },
  test_failed: { label: "连接失败", color: "orange" },
  untested: { label: "未测试", color: "gray" },
};

export type WorkflowDatabaseInput = {
  name: string;
  kind: DatabaseKind;
  /** 以下四项 SQLite 不用 */
  host: string;
  port: number;
  username: string;
  /** 编辑时留空表示沿用原密码 */
  secret: string;
  /** 数据库名；SQLite 为服务器上的绝对路径 */
  database: string;
  tlsMode: DatabaseTlsMode;
  accessMode: DatabaseAccessMode;
  allowPrivateNetwork: boolean;
};

export type WorkflowDatabaseView = Omit<WorkflowDatabaseInput, "secret"> & {
  id: string;
  enabled: boolean;
  status: DatabaseStatus;
  /** 「已配置」加末 4 位；没有密码时为 null */
  secretMask: string | null;
  lastError: string | null;
  usedBy: ReferenceCounts;
};

export type DatabaseTestResult = { durationMs: number } & ({ ok: true; version: string } | { ok: false; error: string });
