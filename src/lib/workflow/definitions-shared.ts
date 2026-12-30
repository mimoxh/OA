/** 流程列表与成员管理的常量和类型，页面与服务端共用 */
import type { StatusMeta } from "@/lib/labels";

/** draft：从未发布；enabled / disabled：已发布，触发开启 / 关闭 */
export type WorkflowStatus = "draft" | "enabled" | "disabled" | "archived";

export const WORKFLOW_STATUS: Record<WorkflowStatus, StatusMeta> = {
  enabled: { label: "已启用", color: "green" },
  disabled: { label: "已停用", color: "gray" },
  draft: { label: "未发布", color: "yellow" },
  archived: { label: "已归档", color: "gray" },
};

export const WORKFLOW_RUN_STATUS: Record<string, StatusMeta> = {
  QUEUED: { label: "排队中", color: "gray" },
  RUNNING: { label: "运行中", color: "blue" },
  WAITING: { label: "等待中", color: "yellow" },
  SUCCEEDED: { label: "成功", color: "green" },
  FAILED: { label: "失败", color: "red" },
  CANCELLED: { label: "已取消", color: "gray" },
};

export const WORKFLOW_ROLE_LABELS = { OWNER: "所有者", EDITOR: "编辑者", RUNNER: "运行者", VIEWER: "查看者" } as const;

/** 可指派的成员角色 */
export const WORKFLOW_MEMBER_ROLE_OPTIONS = [
  { value: "VIEWER", label: "查看者", hint: "查看流程、版本与运行" },
  { value: "RUNNER", label: "运行者", hint: "另可手动运行已发布的流程" },
  { value: "EDITOR", label: "编辑者", hint: "另可编辑草稿、试运行、发布与启停" },
] as const;

export const WORKFLOW_NAME_MAX = 100;
export const WORKFLOW_DESCRIPTION_MAX = 500;

type Person = { id: string; name: string; avatarColor: string };

export type WorkflowListItem = {
  id: string;
  name: string;
  /** 只能看元数据时为 null */
  description: string | null;
  status: WorkflowStatus;
  owner: Person;
  /** 不是成员时为 null（凭 workflow:manage 看到） */
  role: keyof typeof WORKFLOW_ROLE_LABELS | null;
  /** 当前生效的版本号，未发布为 null */
  version: number | null;
  lastRun: { status: string; at: Date } | null;
  updatedAt: Date;
  can: { view: boolean; toggle: boolean; archive: boolean; members: boolean };
};

export type WorkflowMemberItem = Person & {
  role: keyof typeof WORKFLOW_ROLE_LABELS;
  /** 账号在用且有 workflow:view；为 false 时虽是成员也打不开 */
  canOpen: boolean;
};
