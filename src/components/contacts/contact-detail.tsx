"use client";

import { useState, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, MessageSquare, Tag } from "lucide-react";
import { InlineRemarkEditor } from "@/components/im/inline-remark-editor";
import { navigateBack } from "@/components/mobile/nav-stack";
import { BotGrantDialog } from "@/components/orca/bot-grant-dialog";
import { Avatar } from "@/components/ui/avatar";
import { Dot } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { TopBar } from "@/components/ui/page";
import { BOT_KIND_TITLE } from "@/lib/bots/bots-shared";
import type { MemberOption } from "@/lib/oa/types";
import type { ContactCollab } from "@/lib/pms/contact-collab";
import type { ProfileBackground } from "@/lib/profile-background/model";
import { cn } from "@/lib/utils";
import { ProfileBackgroundDialog } from "./background-dialog";
import { CollabSections } from "./collab-sections";
import { PersonActions } from "./contact-actions";
import { ProfileBackdrop } from "./profile-backdrop";
import { ProfileGlassCard } from "./profile-glass-card";
import { contactMessageHref, type BotContact, type ContactDetailData } from "./types";

/** 一项资料：标签与内容分列，长邮箱在自己的格子里折行，不会压到旁边 */
export function ProfileField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-3 text-[13.5px] leading-6">
      <dt className="w-10 shrink-0 text-ink-3">{label}</dt>
      <dd className="min-w-0 flex-1 text-ink [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function BotFields({ bot }: { bot: BotContact }) {
  if (bot.orca) {
    return (
      <>
        <ProfileField label="类型">Orca Bot</ProfileField>
        <ProfileField label="状态">
          <span className="inline-flex items-center gap-1.5">
            <Dot color={bot.orca.online ? "green" : "gray"} />
            {bot.orca.online ? "在线" : "离线"}
          </span>
        </ProfileField>
        <ProfileField label="主机">{bot.orca.hostName ?? "—"}</ProfileField>
        <ProfileField label="简介">{bot.description || "—"}</ProfileField>
        {!bot.orca.isOwner && bot.orca.ownerName && <ProfileField label="授权">由 {bot.orca.ownerName} 授权</ProfileField>}
        <ProfileField label="说明">在消息中与该 Bot 的话题会话内沟通研发任务并参与拍板</ProfileField>
      </>
    );
  }
  return (
    <>
      <ProfileField label="类型">{BOT_KIND_TITLE[bot.botKind]}</ProfileField>
      <ProfileField label="简介">{bot.description || "—"}</ProfileField>
      <ProfileField label="说明">
        {bot.botKind === "webhook" ? "单聊消息或群聊中 @ 它时，消息会转发给外部服务并由其自动回复" : "单聊消息或群聊中 @ 它时，由系统内置 AI 按你的权限自动回复"}
      </ProfileField>
    </>
  );
}

/** 资料面板外框：桌面是列表右侧的一栏，手机上选中了人才整屏显示 */
export function ContactPane({ title, mobile, backHref, background = null, children }: { title: string; mobile: boolean; backHref: string; background?: ProfileBackground; children: ReactNode }) {
  const router = useRouter();
  const back = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigateBack(router);
  };
  return (
    <div className={cn("flex h-app min-w-0 flex-1 flex-col", !mobile && "max-md:hidden")}>
      <div className="max-md:hidden">
        <TopBar crumbs={[{ label: "通讯录" }, { label: title }]} />
      </div>
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-line-chrome bg-canvas px-1.5 md:hidden">
        <Link href={backHref} onClick={back} aria-label="返回通讯录" className="rounded-md p-1.5 text-ink-2 active:bg-hover">
          <ChevronLeft className="size-6" />
        </Link>
        <span className="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{title}</span>
      </div>
      <div className="relative min-h-0 flex-1">
        <ProfileBackdrop background={background} />
        <div className="@container relative h-full overflow-y-auto" data-contact-scroll>
          {children}
        </div>
      </div>
    </div>
  );
}

/** 通讯录资料面板：信息限宽居中，窄容器里操作按钮整组换行、资料改为单列 */
export function ContactDetail({
  contact,
  isSelf,
  meId,
  selected,
  backHref,
  background,
  collab,
  members,
  grantMembers,
}: {
  contact: ContactDetailData;
  isSelf: boolean;
  meId: string;
  /** 地址里明确选了这个人；没选时桌面默认显示自己，手机只显示列表 */
  selected: boolean;
  backHref: string;
  background: ProfileBackground;
  collab: ContactCollab | null;
  /** 发起协作可选的同事 */
  members: MemberOption[];
  /** Orca Bot 授权管理的候选成员（仅所有者有） */
  grantMembers: MemberOption[] | null;
}) {
  const router = useRouter();
  const canRemark = !isSelf;
  const [editing, setEditing] = useState(false);
  const [grantOpen, setGrantOpen] = useState(false);
  // 保存后先用本地结果显示，等 router.refresh() 带回新的备注后自动以服务端数据为准
  const [saved, setSaved] = useState<{ base: string | null; value: string | null } | null>(null);
  const serverRemark = canRemark ? contact.remark : null;
  const remark = saved && saved.base === serverRemark ? saved.value : serverRemark;
  const shown = remark || contact.name;
  const person = contact.kind === "person" ? contact : null;
  const bot = contact.kind === "bot" ? contact : null;
  const orca = bot?.orca;
  const nameClass = "text-[20px] font-semibold leading-tight tracking-[-0.015em]";

  return (
    <ContactPane title={shown} mobile={selected} backHref={backHref} background={background}>
      <div data-contact-detail={contact.id}>
        <div data-contact-body className={cn("mx-auto w-full max-w-[760px] px-4 py-6 @xl:px-8", background ? "@xl:py-12" : "@xl:py-9")}>
          <ProfileGlassCard glass={Boolean(background)}>
            <header className="flex flex-wrap items-center gap-x-6 gap-y-4">
              <div className="flex min-w-0 flex-[1_1_220px] items-center gap-4">
                <Avatar name={shown} color={contact.avatarColor} size={60} />
                <div className="min-w-0 flex-1">
                  <div data-contact-detail-name className={cn("min-w-0", !editing && "truncate")}>
                    {canRemark ? (
                      <InlineRemarkEditor
                        targetId={contact.id}
                        name={contact.name}
                        remark={remark}
                        editing={editing}
                        onEditingChange={setEditing}
                        onSaved={(value) => {
                          setSaved({ base: serverRemark, value });
                          router.refresh();
                        }}
                        className={cn(!editing && "mx-0 px-0 hover:bg-transparent")}
                        nameClassName={nameClass}
                      />
                    ) : (
                      <span className={cn("text-ink", nameClass)}>{shown}</span>
                    )}
                  </div>
                  {!editing && (
                    <div className="mt-1 truncate text-[13.5px] text-ink-3">{[remark ? contact.name : null, contact.title].filter(Boolean).join(" · ") || "—"}</div>
                  )}
                </div>
              </div>
              {isSelf ? (
                <ProfileBackgroundDialog userId={contact.id} background={background} />
              ) : person ? (
                <PersonActions targetId={contact.id} meId={meId} members={members} />
              ) : (
                <div className="flex min-w-0 flex-wrap gap-2">
                  <LinkButton variant="primary" href={contactMessageHref({ id: contact.id, orcaBotId: orca?.botId })} data-contact-action="message">
                    <MessageSquare className="size-3.5" />
                    发消息
                  </LinkButton>
                  {orca?.isOwner && grantMembers && (
                    <Button onClick={() => setGrantOpen(true)} data-testid="orca-grant-open">
                      授权管理
                    </Button>
                  )}
                </div>
              )}
            </header>

            <dl data-contact-fields className="mt-6 grid grid-cols-1 gap-x-8 gap-y-2 border-t border-line pt-5 @2xl:grid-cols-2">
              {person ? (
                <>
                  <ProfileField label="部门">{person.departmentName ?? "—"}</ProfileField>
                  <ProfileField label="职位">{person.title ?? "—"}</ProfileField>
                  <ProfileField label="邮箱">{person.email}</ProfileField>
                  <ProfileField label="电话">{person.phone ? <span className="font-mono">{person.phone}</span> : "—"}</ProfileField>
                  <ProfileField label="角色">{person.roleName}</ProfileField>
                </>
              ) : (
                bot && <BotFields bot={bot} />
              )}
              {canRemark && (
                <ProfileField label="备注">
                  {remark ? <span data-testid="contact-remark-value">{remark}</span> : <span className="text-ink-3">未设置（仅自己可见）</span>}
                  {!editing && (
                    <button type="button" onClick={() => setEditing(true)} data-testid="contact-remark-edit" className="ml-2 inline-flex items-center gap-1 text-[12.5px] text-ink-3 hover:text-ink">
                      <Tag className="size-3" />
                      {remark ? "修改" : "设置"}
                    </button>
                  )}
                </ProfileField>
              )}
            </dl>

            {collab && <CollabSections collab={collab} isSelf={isSelf} />}
          </ProfileGlassCard>
        </div>
        {orca?.isOwner && grantMembers && (
          <BotGrantDialog botId={orca.botId} botName={contact.name} ownerUserId={orca.ownerUserId} members={grantMembers} open={grantOpen} onOpenChange={setGrantOpen} />
        )}
      </div>
    </ContactPane>
  );
}
