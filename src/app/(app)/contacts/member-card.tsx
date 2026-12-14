"use client";

import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Mail, MessageSquare, Phone, Tag } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Button, LinkButton } from "@/components/ui/button";
import { normalizeActionItems, type ActionMenuItem } from "@/components/ui/action-menu";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Properties, Property } from "@/components/ui/page";
import { InlineRemarkEditor } from "@/components/im/inline-remark-editor";
import { BOT_KIND_TITLE, type BotKind } from "@/lib/ai/shared";
import { copyWithToast } from "@/lib/clipboard";
import { BotGrantDialog } from "@/components/orca/bot-grant-dialog";
import type { MemberOption } from "@/lib/oa/types";

export type ContactMember = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  title: string | null;
  avatarColor: string;
  departmentName: string | null;
  roleName: string;
  isBot?: boolean;
  botKind?: BotKind;
  description?: string | null;
  /** 当前用户给对方设置的私有备注 */
  remark?: string | null;
  /** Orca Bot 变体（v5）：botKind "orca" 时的会话与授权上下文 */
  orcaBotId?: string;
  orcaIsOwner?: boolean;
  orcaOwnerUserId?: string | null;
  orcaOwnerName?: string | null;
  orcaOnline?: boolean;
  orcaHostName?: string | null;
};

export function MemberCard({ member, canRemark = true, grantMembers, children }: { member: ContactMember; /** 自己的资料卡不能设置备注 */ canRemark?: boolean; /** Orca Bot 授权管理对话框的候选成员（仅所有者传入） */ grantMembers?: MemberOption[]; children: ReactNode }) {

  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  // 保存后先用本地结果显示，等 router.refresh() 带回新的 member.remark 后自动以服务端数据为准
  const [saved, setSaved] = useState<{ base: string | null; value: string | null } | null>(null);
  const serverRemark = canRemark ? (member.remark ?? null) : null;
  const remark = saved && saved.base === serverRemark ? saved.value : serverRemark;
  const shown = remark || member.name;
  const [grantOpen, setGrantOpen] = useState(false);
  const messageHref = member.botKind === "orca" && member.orcaBotId ? `/messages?orcaBot=${member.orcaBotId}` : `/messages?to=${member.id}`;

  const onContextMenu = (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const items: ActionMenuItem[] = [
      {
        key: "message",
        label: "发消息",
        icon: <MessageSquare />,
        href: messageHref,
      },
      {
        key: "remark",
        label: remark ? "修改备注" : "设置备注",
        icon: <Tag />,
        hidden: !canRemark,
        onSelect: () => {
          setEditing(true);
          setOpen(true);
        },
      },
      { kind: "separator", key: "sep-copy", hidden: !member.email && !member.phone },
      {
        key: "copy-email",
        label: "复制邮箱",
        icon: <Mail />,
        hidden: !member.email,
        onSelect: () => void copyWithToast(member.email, "邮箱已复制", { label: "邮箱" }),
      },
      {
        key: "copy-phone",
        label: "复制电话",
        icon: <Phone />,
        hidden: !member.phone,
        onSelect: () => {
          if (member.phone) void copyWithToast(member.phone, "电话已复制", { label: "电话" });
        },
      },
    ];
    const normalized = normalizeActionItems(items);
    if (!normalized.length) return;
    e.preventDefault();
    e.stopPropagation();
    openGlobalContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: normalized,
      preventCloseAutoFocus: true,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setEditing(false);
      }}
    >
      <DialogTrigger asChild onContextMenu={onContextMenu}>
        {children}
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={shown}
        description={[member.title, member.departmentName].filter(Boolean).join(" · ") || undefined}
        onEscapeKeyDown={(e) => {
          // 编辑备注时 Esc 只退出编辑，不关闭资料卡
          if (!editing) return;
          e.preventDefault();
          setEditing(false);
        }}
        footer={
          <>
            {canRemark && !editing && (
              <Button size="md" onClick={() => setEditing(true)} data-testid="contact-remark-edit">
                <Tag className="size-4" />
                {remark ? "修改备注" : "设置备注"}
              </Button>
            )}
            {member.botKind === "orca" && member.orcaIsOwner && grantMembers && (
              <Button size="md" onClick={() => setGrantOpen(true)} data-testid="orca-grant-open">
                授权管理
              </Button>
            )}
            <LinkButton variant="primary" size="md" href={messageHref}>
              <MessageSquare className="size-4" />
              发消息
            </LinkButton>
          </>
        }
      >
        <div className="flex items-center gap-3 py-2">
          <Avatar name={shown} color={member.avatarColor} size={48} />
          <div className="min-w-0 flex-1">
            {canRemark ? (
              <InlineRemarkEditor
                targetId={member.id}
                name={member.name}
                remark={remark}
                editing={editing}
                onEditingChange={setEditing}
                onSaved={(value) => {
                  setSaved({ base: serverRemark, value });
                  router.refresh();
                }}
              />
            ) : (
              <div className="truncate text-[15px] font-medium text-ink">{shown}</div>
            )}
            {!editing && <div className="truncate text-[13px] text-ink-3">{remark ? `${member.name} · ${member.roleName}` : member.roleName}</div>}
          </div>
        </div>
        {canRemark && (
          <Properties>
            <Property label="备注">
              {remark ? (
                <span className="break-all" data-testid="contact-remark-value">{remark}</span>
              ) : (
                <span className="text-ink-3">未设置（仅自己可见）</span>
              )}
            </Property>
            {remark && <Property label="原名">{member.name}</Property>}
          </Properties>
        )}
        {member.isBot ? (
          member.botKind === "orca" ? (
            <Properties>
              <Property label="类型">Orca Bot</Property>
              <Property label="状态">{member.orcaOnline ? "在线" : "离线"}</Property>
              <Property label="主机">{member.orcaHostName ?? "—"}</Property>
              <Property label="简介">{member.description || "—"}</Property>
              {!member.orcaIsOwner && member.orcaOwnerName && <Property label="授权">由 {member.orcaOwnerName} 授权</Property>}
              <Property label="说明">在消息中与该 Bot 的话题会话内沟通研发任务并参与拍板</Property>
            </Properties>
          ) : (
          <Properties>
            <Property label="类型">{BOT_KIND_TITLE[member.botKind ?? "webhook"]}</Property>
            <Property label="简介">{member.description || "—"}</Property>
            <Property label="说明">
              {member.botKind && member.botKind !== "webhook"
                ? "单聊消息或群聊中 @ 它时，由系统内置 AI 按你的权限自动回复"
                : "单聊消息或群聊中 @ 它时，消息会转发给外部服务并由其自动回复"}
            </Property>
          </Properties>
          )
        ) : (
          <Properties>
            <Property label="部门">{member.departmentName ?? "—"}</Property>
            <Property label="职位">{member.title ?? "—"}</Property>
            <Property label="邮箱">{member.email}</Property>
            <Property label="电话">{member.phone ?? "—"}</Property>
          </Properties>
        )}
      </DialogContent>
      {member.botKind === "orca" && member.orcaIsOwner && grantMembers && member.orcaBotId && (
        <BotGrantDialog
          botId={member.orcaBotId}
          botName={member.name}
          ownerUserId={member.orcaOwnerUserId ?? null}
          members={grantMembers}
          open={grantOpen}
          onOpenChange={setGrantOpen}
        />
      )}
    </Dialog>
  );
}
