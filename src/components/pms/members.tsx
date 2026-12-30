"use client";

import { useState } from "react";
import { Trash2, UserPlus } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { controlRowClass, Select } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Avatar } from "@/components/ui/avatar";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { PROJECT_MEMBER_ROLE } from "@/lib/pms/utils";
import type { UserOption } from "@/lib/members";
import { addProjectMember, removeProjectMember, updateProjectMember } from "@/app/(app)/pms/actions";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { Bot } from "lucide-react";
import { addProjectBotMemberAction, removeProjectBotMemberAction } from "@/app/(app)/orca/actions";
import { BOT_ROLE_META } from "@/lib/orca/types";
import type { ProjectBotCandidateDTO, ProjectBotMemberDTO } from "@/lib/orca/project-bot-members-shared";

export type MemberRow = {
  id: string;
  role: string;
  user: { id: string; name: string; avatarColor: string; title: string | null; email: string };
  open: number;
  done: number;
  hours: number;
};

export function Members({
  projectId,
  ownerId,
  members,
  users,
  canManage,
  botMembers = [],
  botCandidates = [],
  orcaEnabled = false,
}: {
  projectId: string;
  ownerId: string;
  members: MemberRow[];
  users: UserOption[];
  canManage: boolean;
  botMembers?: ProjectBotMemberDTO[];
  botCandidates?: ProjectBotCandidateDTO[];
  orcaEnabled?: boolean;
}) {
  const { run, pending } = useAction();
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState("member");
  const [botId, setBotId] = useState("");
  const showBotBlock = orcaEnabled && (botMembers.length > 0 || botCandidates.length > 0);
  // 负责人决定 B：候选已由服务端按「项目成员 + 对 Bot 有 use 能力」过滤；移出权 = 引入人、Bot 所有者或项目管理者
  const canRemoveBot = (b: ProjectBotMemberDTO) => canManage || b.isOwner || b.introducedByMe;
  const candidates = users.filter((u) => !members.some((m) => m.user.id === u.id));
  return (
    <div>
      {canManage && (
        <div className={cn(controlRowClass, "mb-4 flex-wrap rounded-lg border border-line bg-sidebar p-3")}>
          <UserPlus className="size-4 text-ink-3" />
          <Select value={userId} onChange={(e) => setUserId(e.target.value)} className="w-48 text-[13px] max-md:min-w-0 max-md:flex-1">
            <option value="">选择要添加的成员</option>
            {candidates.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </Select>
          <Select value={role} onChange={(e) => setRole(e.target.value)} className="w-28 text-[13px] max-md:w-24">
            <option value="member">成员</option>
            <option value="viewer">观察者</option>
            <option value="owner">负责人</option>
          </Select>
          <Button
            size="sm"
            variant="primary"
            disabled={!userId}
            loading={pending}
            onClick={() => run(() => addProjectMember(projectId, userId, role), { success: "成员已添加", onSuccess: () => setUserId("") })}
          >
            添加
          </Button>
          <span className="ml-auto text-xs text-ink-3 max-md:ml-0 max-md:basis-full">成员可编辑任务；观察者只读</span>
        </div>
      )}
      <MobileList>
        {members.map((m) => (
          <MobileCard
            key={m.id}
            icon={<Avatar name={m.user.name} color={m.user.avatarColor} size={26} />}
            title={m.user.name}
            subtitle={m.user.title ?? m.user.email}
            badge={
              canManage && m.user.id !== ownerId ? (
                <>
                  <Select
                    value={m.role}
                    aria-label={`${m.user.name} 的角色`}
                    onChange={(e) => run(() => updateProjectMember(m.id, e.target.value), { success: "角色已更新" })}
                    className="h-8 w-24 text-[13px]"
                  >
                    {Object.entries(PROJECT_MEMBER_ROLE).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </Select>
                  <IconButton aria-label="移除成员" onClick={() => run(() => removeProjectMember(m.id), { success: "已移除成员" })}>
                    <Trash2 className="size-4" />
                  </IconButton>
                </>
              ) : (
                <Badge color={m.role === "owner" ? "orange" : m.role === "viewer" ? "gray" : "blue"}>{PROJECT_MEMBER_ROLE[m.role] ?? m.role}</Badge>
              )
            }
            meta={
              <>
                <MobileField label="进行中">{m.open}</MobileField>
                <MobileField label="已完成">{m.done}</MobileField>
              </>
            }
            aside={`${m.hours} h`}
          />
        ))}
      </MobileList>
      <Table className="max-md:hidden">
        <THead>
          <TR>
            <TH>成员</TH>
            <TH>角色</TH>
            <TH className="text-right">进行中任务</TH>
            <TH className="text-right">已完成</TH>
            <TH className="text-right">登记工时</TH>
            <TH className="w-10" />
          </TR>
        </THead>
        <TBody>
          {members.map((m) => (
            <TR key={m.id}>
              <TD>
                <span className="flex items-center gap-2">
                  <Avatar name={m.user.name} color={m.user.avatarColor} size={26} />
                  <span>
                    <span className="block font-medium leading-tight">{m.user.name}</span>
                    <span className="block text-xs text-ink-3">{m.user.title ?? m.user.email}</span>
                  </span>
                </span>
              </TD>
              <TD>
                {canManage && m.user.id !== ownerId ? (
                  <Select
                    value={m.role}
                    onChange={(e) => run(() => updateProjectMember(m.id, e.target.value), { success: "角色已更新" })}
                    className="h-7 w-28 text-[13px]"
                  >
                    {Object.entries(PROJECT_MEMBER_ROLE).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </Select>
                ) : (
                  <Badge color={m.role === "owner" ? "orange" : m.role === "viewer" ? "gray" : "blue"}>{PROJECT_MEMBER_ROLE[m.role] ?? m.role}</Badge>
                )}
              </TD>
              <TD className="text-right tabular-nums">{m.open}</TD>
              <TD className="text-right tabular-nums text-ink-2">{m.done}</TD>
              <TD className="text-right tabular-nums text-ink-2">{m.hours} h</TD>
              <TD>
                {canManage && m.user.id !== ownerId && (
                  <IconButton aria-label="移除成员" onClick={() => run(() => removeProjectMember(m.id), { success: "已移除成员" })}>
                    <Trash2 className="size-3.5" />
                  </IconButton>
                )}
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
      {showBotBlock && (
        <div className="mt-6" data-orca-project-bot-members>
          <div className="mb-2 flex items-center gap-2">
            <Bot className="size-4 text-ink-3" />
            <span className="text-sm font-medium text-ink">Orca Bot 成员</span>
          </div>
          {botCandidates.length > 0 && (
            <div className={cn(controlRowClass, "mb-3 flex-wrap rounded-lg border border-line bg-sidebar p-3")} data-orca-project-bot-add>
              <Select value={botId} onChange={(e) => setBotId(e.target.value)} className="w-64 text-[13px] max-md:min-w-0 max-md:flex-1" aria-label="选择要拉入的 Orca Bot">
                <option value="">选择要拉入的 Orca Bot</option>
                {botCandidates.map((b) => (
                  <option key={b.botId} value={b.botId}>
                    {`Orca · ${b.botName}（${BOT_ROLE_META[b.roleTag]?.label ?? b.roleTag}）${b.isOwner ? "" : " · 已获授权"}`}
                  </option>
                ))}
              </Select>
              <Button
                size="sm"
                variant="primary"
                disabled={!botId}
                loading={pending}
                onClick={() => run(() => addProjectBotMemberAction(projectId, botId), { success: "已拉入项目", onSuccess: () => setBotId("") })}
              >
                添加
              </Button>
            </div>
          )}
          <p className="mb-2 text-xs text-ink-3">仅你本人拥有或被授权的 Orca Bot 会显示在这里；其他成员看不到这些 Bot。</p>
          <MobileList>
            {botMembers.map((b) => (
              <MobileCard
                key={b.botId}
                icon={<Avatar name={b.name} color={b.avatarColor} size={26} />}
                title={
                  <span className="inline-flex items-center gap-1.5">
                    {b.name}
                    <span className="shrink-0 rounded-[4px] border border-line px-1 py-px text-[10.5px] leading-[1.5] text-ink-3">Orca</span>
                    {b.isPrimary && <span className="text-[10.5px] text-ink-3">主责</span>}
                  </span>
                }
                subtitle={`${BOT_ROLE_META[b.roleTag]?.label ?? b.roleTag}${b.specialty ? ` · ${b.specialty}` : ""}`}
                badge={
                  canRemoveBot(b) ? (
                    <span data-orca-project-bot-row={b.botId}>
                      <IconButton aria-label="移出 Orca Bot" onClick={() => run(() => removeProjectBotMemberAction(projectId, b.botId), { success: "已移出项目" })}>
                        <Trash2 className="size-4" />
                      </IconButton>
                    </span>
                  ) : undefined
                }
              />
            ))}
          </MobileList>
          <Table className="max-md:hidden">
            <THead>
              <TR>
                <TH>Bot</TH>
                <TH>职责</TH>
                <TH className="w-10" />
              </TR>
            </THead>
            <TBody>
              {botMembers.map((b) => (
                <TR key={b.botId} data-orca-project-bot-row={b.botId}>
                  <TD>
                    <span className="flex items-center gap-2">
                      <Avatar name={b.name} color={b.avatarColor} size={26} />
                      <span>
                        <span className="flex items-center gap-1.5 font-medium leading-tight">
                          {b.name}
                          <span className="shrink-0 rounded-[4px] border border-line px-1 py-px text-[10.5px] leading-[1.5] text-ink-3">Orca</span>
                          {b.isPrimary && <span className="text-[10.5px] text-ink-3">主责</span>}
                        </span>
                        {b.specialty && <span className="block text-xs text-ink-3">{b.specialty}</span>}
                      </span>
                    </span>
                  </TD>
                  <TD className="text-ink-2">{BOT_ROLE_META[b.roleTag]?.label ?? b.roleTag}</TD>
                  <TD>
                    {canRemoveBot(b) && (
                      <IconButton aria-label="移出 Orca Bot" onClick={() => run(() => removeProjectBotMemberAction(projectId, b.botId), { success: "已移出项目" })}>
                        <Trash2 className="size-3.5" />
                      </IconButton>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </div>
  );
}
