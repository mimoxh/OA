/**
 * 统一任务详情（项目任务与独立任务共用）的数据形状：服务端加载器（src/app/(app)/pms/tasks/load-task-detail.ts）产出，
 * 任务抽屉 / 任务永久链接页渲染。只含类型，客户端与服务端共用。
 */
import type { UserOption } from "@/lib/crm/types";
import type { TaskSourceInfo } from "@/lib/im/types";
import type { TaskAttachmentDTO } from "@/lib/pms/task-attachment-types";
import type { ProjectOrcaDispatchOptionsDTO, TaskOrcaRunDTO } from "@/lib/orca/types";
import type { TaskOrcaLinkDTO } from "@/lib/orca/v3/task-links";

export type TaskStatusKey = "TODO" | "IN_PROGRESS" | "REVIEW" | "DONE";
export type TaskPriorityKey = "LOW" | "MEDIUM" | "HIGH" | "URGENT";

/** aiAssisted：他人私有 Orca Bot 投影成的引入人（v5 #6），界面带「由 AI 协助」标记 */
type Person = { name: string; avatarColor: string; id?: string; aiAssisted?: boolean };

export type DrawerTask = {
  id: string;
  no: number;
  /** 任务编号：独立任务 TSK-n，项目任务 PRJ001-n */
  code: string;
  /** 为空即独立任务 */
  projectId: string | null;
  title: string;
  typeId: string | null;
  description: string | null;
  status: TaskStatusKey;
  priority: TaskPriorityKey;
  assigneeId: string | null;
  /** 负责人（他人私有 Bot 投影为引入人时 aiAssisted = true） */
  assignee: { id: string; name: string; aiAssisted: boolean } | null;
  /** 负责人 / 协作人里由私有 Bot 投影成引入人的人员 id（界面带「由 AI 协助」标记） */
  aiAssistedIds: string[];
  reporterId: string;
  reporter: Person;
  collaboratorIds: string[];
  startDate: Date | null;
  dueDate: Date | null;
  estimateHours: number | null;
  milestoneId: string | null;
  parent: { id: string; title: string } | null;
  createdAt: Date;
  completedAt: Date | null;
  /** 来源会话成员可见（独立任务） */
  sourceVisible: boolean;
  subtasks: {
    id: string;
    no: number;
    title: string;
    status: TaskStatusKey;
    priority: TaskPriorityKey;
    assigneeId: string | null;
    dueDate: Date | null;
    typeId: string | null;
    milestoneId: string | null;
    assignee: Person | null;
  }[];
  timeLogs: { id: string; hours: number; date: Date; note: string | null; userId: string; user: Person }[];
  comments: { id: string; content: string; createdAt: Date; authorId: string; author: Person }[];
  activity: { id: string; detail: string | null; createdAt: Date; user: Person | null }[];
};

export type TaskDetailData = {
  task: DrawerTask;
  project: { id: string; code: string; name: string; icon: string } | null;
  /** 负责人候选与评论 @ 提及候选：项目任务为项目成员，独立任务为全体在职成员 */
  members: UserOption[];
  /** 协作人候选：全体在职成员 */
  people: UserOption[];
  milestones: { id: string; name: string }[];
  types: { id: string; name: string; color: string }[];
  /** 可选的父任务（同项目 / 同为独立任务的顶层任务） */
  parentOptions: { id: string; title: string }[];
  canEdit: boolean;
  /** 可删除他人的评论 / 工时（项目负责人或管理员；独立任务为创建人） */
  canManage: boolean;
  /** 可安排 / 变更负责人（项目任务仅项目管理者；独立任务按既有参与人规则） */
  canAssign: boolean;
  /** 可管理协作人（项目任务为负责人或项目管理者；独立任务按既有规则） */
  canManageCollaborators: boolean;
  canDelete: boolean;
  /** 来源对话（按当前查看者解析） */
  source: TaskSourceInfo;
  /** 任务显式附件与关联资料（按当前查看者权限实时水合） */
  attachments: TaskAttachmentDTO[];
  /** Orca 自动研发运行态（插件关闭或未发起时为 null） */
  orcaRun?: TaskOrcaRunDTO | null;
  /** 当前项目的 Orca 派单候选（仓库白名单 + 已装配专职 Bot 及其受控虚拟 User；插件关闭或独立任务时为 null） */
  orcaDispatchOptions?: ProjectOrcaDispatchOptionsDTO | null;
  /** v4 轻量 Orca Bot 会话 / 事项关联（独立任务与项目任务均支持，对普通成员隐藏未共享会话详情） */
  orcaLinks?: TaskOrcaLinkDTO[];
  /** 当前用户是否具备将本任务轻量「交给 Orca Bot」的权限（插件启用且具备 orca:admin） */
  canOrcaHandoff?: boolean;
};
