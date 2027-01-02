import type { BotBadgeKind } from "@/lib/bots/bots-shared";

/** 列表里的一行：成员或查看者可见的机器人 */
export type ContactRow = {
  id: string;
  /** 原名 */
  name: string;
  /** 当前用户给对方设置的私有备注 */
  remark: string | null;
  avatarColor: string | null;
  subtitle: string;
  email: string;
  phone: string | null;
  letter: string | null;
  groupKey: string;
  group: string;
  groupOrder: number;
  botKind?: BotBadgeKind;
  orcaBotId?: string;
};

type ContactBase = { id: string; name: string; remark: string | null; avatarColor: string | null; title: string | null };

export type PersonContact = ContactBase & { kind: "person"; email: string; phone: string | null; departmentName: string | null; roleName: string };

export type BotContact = ContactBase & {
  kind: "bot";
  botKind: BotBadgeKind;
  description: string | null;
  /** Orca Bot 的会话与授权上下文 */
  orca?: { botId: string; isOwner: boolean; ownerUserId: string | null; ownerName: string | null; online: boolean; hostName: string | null };
};

export type ContactDetailData = PersonContact | BotContact;

export const contactMessageHref = (c: { id: string; orcaBotId?: string }) => (c.orcaBotId ? `/messages?orcaBot=${c.orcaBotId}` : `/messages?to=${c.id}`);
