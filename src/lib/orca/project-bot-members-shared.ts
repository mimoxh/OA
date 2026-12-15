/**
 * 模块 3 的客户端安全共享层：实时事件名与 DTO 类型。
 * 仅类型导入（编译期擦除），客户端组件一律从这里取，绝不引服务端实现 project-bot-members.ts。
 */
import type { BotRoleTag } from "./types";
import type { VisibleBotId, VisibleBotName } from "./visible-bot-shared";

export type ProjectBotMemberDTO = {
  botId: VisibleBotId;
  virtualUserId: string | null;
  name: string;
  botName: VisibleBotName;
  avatarColor: string;
  roleTag: BotRoleTag;
  specialty: string | null;
  isOwner: boolean;
  /** 查看者就是引入人（把它拉进项目的人）：引入人可以把它移出 */
  introducedByMe: boolean;
  isPrimary: boolean;
  addedAt: string;
};

export type ProjectBotCandidateDTO = {
  botId: VisibleBotId;
  name: string;
  botName: VisibleBotName;
  avatarColor: string;
  roleTag: BotRoleTag;
  specialty: string | null;
  isOwner: boolean;
  paused: boolean;
};

export const ORCA_PROJECT_BOTS_EVENT = "orca.project.bots";

/** 查看者可见挂载按 [isPrimary desc, createdAt asc] 排列时，只有第一个对该查看者显示为主责。 */
export function viewerPrimaryBotIds<T>(visibleMounts: readonly T[], botIdOf: (mount: T) => string): Set<string> {
  return new Set(visibleMounts.length ? [botIdOf(visibleMounts[0])] : []);
}
