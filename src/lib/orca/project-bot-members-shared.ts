/**
 * 模块 3 的客户端安全共享层：实时事件名与 DTO 类型。
 * 仅类型导入（编译期擦除），客户端组件一律从这里取，绝不引服务端实现 project-bot-members.ts。
 */
import type { BotRoleTag } from "./types";

export type ProjectBotMemberDTO = {
  botId: string;
  virtualUserId: string | null;
  name: string;
  botName: string;
  avatarColor: string;
  roleTag: BotRoleTag;
  specialty: string | null;
  isOwner: boolean;
  isPrimary: boolean;
  addedAt: string;
};

export type ProjectBotCandidateDTO = {
  botId: string;
  name: string;
  botName: string;
  avatarColor: string;
  roleTag: BotRoleTag;
  specialty: string | null;
  isOwner: boolean;
  paused: boolean;
};

export const ORCA_PROJECT_BOTS_EVENT = "orca.project.bots";
