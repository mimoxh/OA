import { UserX } from "lucide-react";
import { ContactDetail, ContactPane } from "@/components/contacts/contact-detail";
import { ContactList } from "@/components/contacts/contact-list";
import type { ContactDetailData, ContactRow } from "@/components/contacts/types";
import { flattenDepartments } from "@/components/settings/dept-utils";
import { EmptyState } from "@/components/ui/page";
import { requireUser } from "@/lib/auth/dal";
import { viewableBotUserWhere } from "@/lib/bots/access";
import { BOT_KIND_TITLE, botKindOf } from "@/lib/bots/bots-shared";
import { contactsDeptScope, departmentPaths } from "@/lib/contacts";
import { db } from "@/lib/db";
import { getRemarkMap } from "@/lib/im/remarks";
import { getMemberOptions } from "@/lib/oa/server";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { groupByPinyin } from "@/lib/pinyin";
import { loadContactCollab } from "@/lib/pms/contact-collab";
import { profileBackgroundOf } from "@/lib/profile-background/model";

export const metadata = { title: "通讯录" };

const BOTS_KEY = "bots";
const ORCA_KEY = "orca";
const param = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim() : "");
const includes = (q: string, ...texts: (string | null | undefined)[]) => texts.some((t) => t?.toLowerCase().includes(q));

/** 通讯录：左侧成员列表，右侧资料面板。?member= 选中的人，?q= 搜索，?dept= 只看某个部门（或 bots / orca） */
export default async function ContactsPage({ searchParams }: PageProps<"/contacts">) {
  const user = await requireUser();
  const sp = await searchParams;
  const deptId = param(sp.dept);
  const q = param(sp.q);
  const memberId = param(sp.member);

  // 机器人只列查看者可见的：自己的 Webhook 机器人、对自己开放的 AI Agent、自己的或授权给自己的 Orca Bot
  const botWhere = await viewableBotUserWhere(db, user, { kinds: ["webhook", "ai"] });
  const [depts, users, bots, remarks, orcaBots] = await Promise.all([
    db.department.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    db.user.findMany({
      where: { active: true, isBot: false },
      select: { id: true, name: true, email: true, phone: true, title: true, avatarColor: true, departmentId: true },
      orderBy: { name: "asc" },
    }),
    db.user.findMany({
      where: botWhere,
      include: { webhookConnector: { select: { description: true } }, aiAgent: { select: { provider: { select: { kind: true } } } } },
      orderBy: { name: "asc" },
    }),
    getRemarkMap(db, user.id),
    loadContactsOrcaBots(db, user),
  ]);

  // ── 列表 ──
  const flat = flattenDepartments(depts);
  const paths = departmentPaths(flat);
  const deptOrder = new Map(flat.map((d, i) => [d.id, i]));
  const scope = contactsDeptScope(depts, deptId);
  const needle = q.toLowerCase();
  const shownName = (u: { id: string; name: string }) => remarks[u.id] || u.name;

  const people: ContactRow[] =
    deptId === BOTS_KEY || deptId === ORCA_KEY
      ? []
      : groupByPinyin(
          users.filter(
            (u) => (!scope || scope.memberDeptIds.includes(u.departmentId ?? "")) && (!needle || includes(needle, u.name, remarks[u.id], u.email, u.title, u.phone)),
          ),
          shownName,
        ).flatMap(({ letter, items }) =>
          items.map((u) => {
            const dept = u.departmentId && paths.has(u.departmentId) ? u.departmentId : null;
            return {
              id: u.id,
              name: u.name,
              remark: remarks[u.id] ?? null,
              avatarColor: u.avatarColor,
              subtitle: [remarks[u.id] ? u.name : null, u.title].filter(Boolean).join(" · ") || "—",
              email: u.email,
              phone: u.phone,
              letter,
              groupKey: dept ?? "none",
              group: dept ? paths.get(dept)! : "未分配部门",
              groupOrder: dept ? deptOrder.get(dept)! : flat.length,
            };
          }),
        );
  // 机器人没有部门：选了某个部门时不列
  const botRow = { email: "", phone: null, letter: null };
  const botRows: ContactRow[] =
    scope || deptId === ORCA_KEY
      ? []
      : bots
          .filter((b) => !needle || includes(needle, b.name, b.title, remarks[b.id]))
          .map((b) => {
            const botKind = botKindOf(b) ?? "webhook";
            const remark = remarks[b.id] ?? null;
            const subtitle = remark ? `${b.name} · ${BOT_KIND_TITLE[botKind]}` : BOT_KIND_TITLE[botKind];
            return { ...botRow, id: b.id, name: b.name, remark, avatarColor: b.avatarColor, subtitle, groupKey: BOTS_KEY, group: "机器人", groupOrder: flat.length + 1, botKind };
          });
  const orcaRows: ContactRow[] =
    scope || deptId === BOTS_KEY
      ? []
      : orcaBots
          .filter((b) => !needle || includes(needle, b.botName, b.specialty, remarks[b.virtualUserId]))
          .map((b) => ({
            ...botRow,
            id: b.virtualUserId,
            name: b.botName,
            remark: remarks[b.virtualUserId] ?? null,
            avatarColor: b.avatarColor,
            subtitle: b.specialty ?? b.roleTag ?? "专职研发 Bot",
            groupKey: ORCA_KEY,
            group: "Orca Bot",
            groupOrder: flat.length + 2,
            botKind: "orca" as const,
            orcaBotId: b.botId,
          }));

  // ── 资料面板：没选人时显示自己 ──
  const targetId = memberId || user.id;
  const person = await db.user.findFirst({
    where: { id: targetId, active: true, isBot: false },
    select: {
      id: true, name: true, email: true, phone: true, title: true, avatarColor: true, departmentId: true,
      profileBgType: true, profileBgValue: true, profileBgMime: true,
      role: { select: { name: true } },
    },
  });
  const bot = person ? undefined : bots.find((b) => b.id === targetId);
  const orcaBot = person ? undefined : orcaBots.find((b) => b.virtualUserId === targetId);
  let contact: ContactDetailData | null = null;
  if (person) {
    contact = {
      kind: "person",
      id: person.id,
      name: person.name,
      remark: remarks[person.id] ?? null,
      avatarColor: person.avatarColor,
      title: person.title,
      email: person.email,
      phone: person.phone,
      departmentName: person.departmentId ? (paths.get(person.departmentId) ?? null) : null,
      roleName: person.role.name,
    };
  } else if (bot) {
    const botKind = botKindOf(bot) ?? "webhook";
    contact = {
      kind: "bot",
      id: bot.id,
      name: bot.name,
      remark: remarks[bot.id] ?? null,
      avatarColor: bot.avatarColor,
      title: bot.title ?? BOT_KIND_TITLE[botKind],
      botKind,
      description: botKind === "webhook" ? (bot.webhookConnector?.description ?? null) : bot.title,
    };
  } else if (orcaBot) {
    contact = {
      kind: "bot",
      id: orcaBot.virtualUserId,
      name: orcaBot.botName,
      remark: remarks[orcaBot.virtualUserId] ?? null,
      avatarColor: orcaBot.avatarColor,
      title: "Orca Bot",
      botKind: "orca",
      description: orcaBot.specialty,
      orca: { botId: orcaBot.botId, isOwner: orcaBot.isOwner, ownerUserId: orcaBot.ownerUserId, ownerName: orcaBot.ownerName, online: orcaBot.online, hostName: orcaBot.hostName },
    };
  }

  const isSelf = person?.id === user.id;
  const [collab, members] = await Promise.all([
    person ? loadContactCollab(db, user, person.id) : null,
    // 发起协作与 Orca Bot 授权才需要选人
    (person && !isSelf) || orcaBot?.isOwner ? getMemberOptions() : [],
  ]);

  const query = { ...(deptId ? { dept: deptId } : {}), ...(q ? { q } : {}) };
  const backHref = Object.keys(query).length ? `/contacts?${new URLSearchParams(query)}` : "/contacts";
  const deptFilter = deptId === BOTS_KEY ? "机器人" : deptId === ORCA_KEY ? "Orca Bot" : scope ? (paths.get(deptId) ?? null) : null;

  return (
    <div className="flex min-h-app">
      <ContactList rows={[...people, ...botRows, ...orcaRows]} meId={user.id} activeId={contact?.id ?? null} selected={Boolean(memberId)} query={query} deptFilter={deptFilter} />
      {contact ? (
        <ContactDetail
          key={contact.id}
          contact={contact}
          isSelf={isSelf}
          meId={user.id}
          selected={Boolean(memberId)}
          backHref={backHref}
          background={person ? profileBackgroundOf(person) : null}
          collab={collab}
          members={person ? members : []}
          grantMembers={orcaBot?.isOwner ? members : null}
        />
      ) : (
        // 停用的人、不存在的人和无权看到的机器人都是同一句话，不透露是哪一种
        <ContactPane title="通讯录" mobile backHref={backHref}>
          <div className="mx-auto max-w-[520px] px-4 py-16" data-contact-missing>
            <EmptyState icon={<UserX />} title="找不到这位联系人" description="对方可能已离开，或者你没有查看权限。" />
          </div>
        </ContactPane>
      )}
    </div>
  );
}
