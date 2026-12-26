import Link from "next/link";
import { Bot, Sparkles, Users } from "lucide-react";
import { requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { flattenDepartments } from "@/components/settings/dept-utils";
import { ContextPanel } from "@/components/shell/context-panel";
import { Avatar } from "@/components/ui/avatar";
import { DEFAULT_AVATAR_COLOR } from "@/components/ui/avatar-palette";
import { Badge } from "@/components/ui/badge";
import { SearchInput } from "@/components/ui/common";
import { EmptyState, Page, TopBar } from "@/components/ui/page";
import { contactsDeptScope } from "@/lib/contacts";
import { viewableBotUserWhere } from "@/lib/bots/access";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { getMemberOptions } from "@/lib/oa/server";
import { getRemarkMap } from "@/lib/im/remarks";
import { BOT_KIND_BADGE, BOT_KIND_BADGE_COLOR, BOT_KIND_TITLE, botKindOf, type BotKind } from "@/lib/ai/shared";
import { groupByPinyin, INDEX_LETTERS, letterAnchorId } from "@/lib/pinyin";
import { cn } from "@/lib/utils";
import { LetterIndex } from "./letter-index";
import { MemberCard } from "./member-card";

export const metadata = { title: "通讯录" };

function DeptLink({ href, label, count, depth = 0, active }: { href: string; label: string; count: number; depth?: number; active: boolean }) {
  return (
    <Link
      href={href}
      className={cn(
        "flex h-[30px] items-center gap-2 rounded-md px-2 text-sm text-ink-2 transition-colors duration-instant hover:bg-active/70",
        active && "bg-active/80 font-medium text-ink",
      )}
      style={{ paddingLeft: 8 + depth * 14 }}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="text-xs tabular-nums text-ink-3">{count}</span>
    </Link>
  );
}

export default async function ContactsPage({ searchParams }: PageProps<"/contacts">) {
  const user = await requireUser();
  const sp = await searchParams;
  const deptId = typeof sp.dept === "string" ? sp.dept : "";
  const q = typeof sp.q === "string" ? sp.q.trim() : "";

  const BOTS_KEY = "bots";
  const ORCA_KEY = "orca";
  const showBotsOnly = deptId === BOTS_KEY || deptId === ORCA_KEY;
  const botWhere = await viewableBotUserWhere(db, user, { kinds: ["webhook", "ai"] });
  const [depts, counts, botCount, remarks, orcaBotsAll] = await Promise.all([
    db.department.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    db.user.groupBy({ by: ["departmentId"], where: { active: true, isBot: false }, _count: { _all: true } }),
    db.user.count({ where: botWhere }),
    getRemarkMap(db, user.id),
    // Orca Bot 分组：插件关闭或无可访问 bot 时零查询早退
    loadContactsOrcaBots(db, user),
  ]);
  // 授权对话框候选成员：仅当用户拥有自有 Orca Bot 时才补拉（普通成员零额外查询）
  const grantMemberOptions = orcaBotsAll.some((b) => b.isOwner) ? await getMemberOptions() : [];
  // 搜索同时匹配自己设置的备注
  const remarkHitIds = q ? Object.entries(remarks).filter(([, r]) => r.toLowerCase().includes(q.toLowerCase())).map(([id]) => id) : [];
  const byRemark = remarkHitIds.length ? [{ id: { in: remarkHitIds } }] : [];
  const countMap = new Map(counts.map((c) => [c.departmentId, c._count._all]));
  const total = counts.reduce((s, c) => s + c._count._all, 0);
  const flat = flattenDepartments(depts);

  const scope = contactsDeptScope(depts, deptId);
  const deptIds = scope?.memberDeptIds ?? null;

  const search = q
    ? { OR: [{ name: { contains: q } }, { email: { contains: q } }, { title: { contains: q } }, { phone: { contains: q } }, ...byRemark] }
    : {};
  // Orca Bot：名称 / 专长（loader 内）+ 备注匹配
  const orcaBots = q
    ? orcaBotsAll.filter((b) => {
        const ql = q.toLowerCase();
        return b.botName.toLowerCase().includes(ql) || (b.specialty ?? "").toLowerCase().includes(ql) || (remarks[b.virtualUserId] ?? "").toLowerCase().includes(ql);
      })
    : orcaBotsAll;
  // 部门分组下不展示机器人；Orca Bot 仅在「全部成员」与「Orca Bot」分组展示
  const orcaBotsShown = deptIds ? [] : orcaBots;
  const [users, bots] = await Promise.all([
    showBotsOnly
      ? Promise.resolve([])
      : db.user.findMany({
          where: { active: true, isBot: false, ...(deptIds ? { departmentId: { in: deptIds } } : {}), ...search },
          include: { department: { select: { name: true } }, role: { select: { name: true } } },
          orderBy: { name: "asc" },
        }),
    // 机器人无部门：仅在「全部成员」与「机器人」分组下展示当前用户可见的机器人（自己的 Webhook 机器人 + 对自己开放的 AI Agent）
    deptIds || deptId === ORCA_KEY
      ? Promise.resolve([])
      : db.user.findMany({
          where: { AND: [botWhere, ...(q ? [{ OR: [{ name: { contains: q } }, { title: { contains: q } }, ...byRemark] }] : [])] },
          include: {
            webhookConnector: { select: { description: true } },
            aiAgent: { select: { provider: { select: { kind: true } } } },
          },
          orderBy: { name: "asc" },
        }),
  ]);

  const hrefFor = (dept: string | null) => {
    const p = new URLSearchParams();
    if (dept) p.set("dept", dept);
    if (q) p.set("q", q);
    const s = p.toString();
    return s ? `/contacts?${s}` : "/contacts";
  };

  const shownName = (u: { id: string; name: string }) => remarks[u.id] || u.name;
  const groups = groupByPinyin(users, shownName);
  const subDepts = scope ? flat.filter((d) => scope.children.some((c) => c.id === d.id)) : [];

  const selectedName = deptId === BOTS_KEY ? "机器人" : deptId === ORCA_KEY ? "Orca Bot" : deptId ? flat.find((d) => d.id === deptId)?.name ?? "部门" : "全部成员";

  return (
    <div className="flex min-h-app">
      <ContextPanel title="通讯录" className="max-md:hidden">
        <nav className="space-y-px pt-1">
          <DeptLink href={hrefFor(null)} label="全部成员" count={total} active={!deptId} />
          {flat.map((d) => (
            <DeptLink key={d.id} href={hrefFor(d.id)} label={d.name} count={countMap.get(d.id) ?? 0} depth={d.depth} active={deptId === d.id} />
          ))}
          {botCount > 0 && <DeptLink href={hrefFor(BOTS_KEY)} label="机器人" count={botCount} active={deptId === BOTS_KEY} />}
          {orcaBotsAll.length > 0 && <DeptLink href={hrefFor(ORCA_KEY)} label="Orca Bot" count={orcaBotsAll.length} active={deptId === ORCA_KEY} />}
        </nav>
      </ContextPanel>
      <div className="min-w-0 flex-1">
        <TopBar mobileTitle="通讯录" crumbs={[{ label: "通讯录" }, { label: selectedName }]} actions={<SearchInput placeholder="搜索姓名、备注、邮箱、职位、电话…" />} />
        <Page wide className="max-md:px-3">
          {/* 手机布局没有左侧部门栏，用横向滚动的部门标签代替 */}
          <div className="-mx-3 flex gap-1.5 overflow-x-auto px-3 pt-1 [scrollbar-width:none] md:hidden">
            {[
              { id: null, label: "全部成员", count: total },
              ...flat.map((d) => ({ id: d.id, label: d.name, count: countMap.get(d.id) ?? 0 })),
              ...(botCount > 0 ? [{ id: BOTS_KEY, label: "机器人", count: botCount }] : []),
              ...(orcaBotsAll.length > 0 ? [{ id: ORCA_KEY, label: "Orca Bot", count: orcaBotsAll.length }] : []),
            ].map((d) => {
              const active = (d.id ?? "") === deptId;
              return (
                <Link
                  key={d.id ?? "all"}
                  href={hrefFor(d.id)}
                  replace
                  className={cn(
                    "shrink-0 rounded-full border px-3 py-1 text-[13px]",
                    active ? "border-accent bg-accent-soft text-accent" : "border-line bg-canvas text-ink-2",
                  )}
                >
                  {d.label}
                  <span className="ml-1 text-xs text-ink-3">{d.count}</span>
                </Link>
              );
            })}
          </div>
          {subDepts.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[13px] text-ink-3">
              <span>下级部门</span>
              {subDepts.map((d) => (
                <Link key={d.id} href={hrefFor(d.id)} replace className="rounded-md px-1.5 py-0.5 text-accent hover:bg-hover">
                  {d.name}
                  <span className="ml-1 text-xs text-ink-3">{countMap.get(d.id) ?? 0}</span>
                </Link>
              ))}
            </div>
          )}
          {/* overflow-clip 而不是 overflow-hidden：保留圆角裁切，同时不打断手机端字母分组标题的吸顶 */}
          <div className="mt-4 divide-y divide-line overflow-clip rounded-lg border border-line bg-canvas max-md:mr-3">
            {users.length === 0 && bots.length === 0 && orcaBotsShown.length === 0 ? (
              <div className="p-4">
                <EmptyState icon={<Users />} title="没有找到成员" description="换个搜索词或部门试试。" />
              </div>
            ) : (
              groups.flatMap(({ letter, items }) => [
                <div
                  key={`letter-${letter}`}
                  id={letterAnchorId(letter)}
                  className="sticky top-[calc(var(--sat)+2.75rem)] z-10 scroll-mt-[calc(var(--sat)+2.75rem)] bg-sidebar px-4 py-1 text-xs font-semibold text-ink-2 md:hidden"
                >
                  {letter}
                </div>,
                ...items.map((u) => (
                <MemberCard
                  key={u.id}
                  canRemark={u.id !== user.id}
                  member={{
                    id: u.id,
                    name: u.name,
                    email: u.email,
                    phone: u.phone,
                    title: u.title,
                    avatarColor: u.avatarColor,
                    departmentName: u.department?.name ?? null,
                    roleName: u.role.name,
                    remark: remarks[u.id] ?? null,
                  }}
                >
                  <button type="button" className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors duration-instant hover:bg-hover" data-contact-id={u.id}>
                    <Avatar name={shownName(u)} color={u.avatarColor} size={36} />
                    <span className="w-44 min-w-0 shrink-0 max-sm:flex-1">
                      <span className="block truncate text-sm font-medium text-ink" data-contact-name>{shownName(u)}</span>
                      <span className="block truncate text-xs text-ink-3">{remarks[u.id] ? [u.name, u.title].filter(Boolean).join(" · ") : (u.title ?? "—")}</span>
                    </span>
                    <span className="hidden w-32 truncate text-sm text-ink-2 sm:block">{u.department?.name ?? "—"}</span>
                    <span className="hidden min-w-0 flex-1 truncate text-sm text-ink-2 md:block">{u.email}</span>
                    <span className="hidden w-32 truncate text-sm text-ink-2 lg:block">{u.phone ?? "—"}</span>
                  </button>
                </MemberCard>
                )),
              ])
            )}
            {deptId === BOTS_KEY ? null : null}
            {bots.map((b) => {
              const kind: BotKind = botKindOf(b) ?? "webhook";
              const description = kind === "webhook" ? (b.webhookConnector?.description ?? null) : b.title;
              return (
                <MemberCard
                  key={b.id}
                  member={{
                    id: b.id,
                    name: b.name,
                    email: "",
                    phone: null,
                    title: b.title ?? BOT_KIND_TITLE[kind],
                    avatarColor: b.avatarColor,
                    departmentName: null,
                    roleName: BOT_KIND_TITLE[kind],
                    isBot: true,
                    botKind: kind,
                    description,
                    remark: remarks[b.id] ?? null,
                  }}
                >
                  <button type="button" className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors duration-instant hover:bg-hover" data-contact-id={b.id}>
                    <Avatar name={shownName(b)} color={b.avatarColor} size={36} />
                    <span className="w-44 min-w-0 shrink-0 max-sm:flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-ink" data-contact-name>{shownName(b)}</span>
                        <Badge color={BOT_KIND_BADGE_COLOR[kind]}>
                          {kind === "webhook" ? <Bot className="mr-0.5 size-3" /> : <Sparkles className="mr-0.5 size-3" />}
                          {BOT_KIND_BADGE[kind]}
                        </Badge>
                      </span>
                      <span className="block truncate text-xs text-ink-3">{remarks[b.id] ? `${b.name} · ${BOT_KIND_TITLE[kind]}` : BOT_KIND_TITLE[kind]}</span>
                    </span>
                    <span className="hidden min-w-0 flex-1 truncate text-sm text-ink-2 sm:block">{description ?? "—"}</span>
                  </button>
                </MemberCard>
              );
            })}
            {deptId !== BOTS_KEY && orcaBotsShown.length > 0 && (
              <>
                <div className="bg-sidebar px-4 py-1 text-xs font-semibold text-ink-2" data-orca-contacts-group>
                  Orca Bot
                </div>
                {orcaBotsShown.map((ob) => (
                  <MemberCard
                    key={ob.botId}
                    grantMembers={ob.isOwner ? grantMemberOptions : undefined}
                    member={{
                      id: ob.virtualUserId,
                      name: ob.botName,
                      email: "",
                      phone: null,
                      title: "Orca Bot",
                      avatarColor: ob.avatarColor ?? DEFAULT_AVATAR_COLOR,
                      departmentName: null,
                      roleName: "Orca Bot",
                      isBot: true,
                      botKind: "orca",
                      description: ob.specialty,
                      remark: remarks[ob.virtualUserId] ?? null,
                      orcaBotId: ob.botId,
                      orcaIsOwner: ob.isOwner,
                      orcaOwnerUserId: ob.ownerUserId,
                      orcaOwnerName: ob.ownerName,
                      orcaOnline: ob.online,
                      orcaHostName: ob.hostName,
                    }}
                  >
                    <button type="button" className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors duration-instant hover:bg-hover" data-contact-orca-bot={ob.botId}>
                      <Avatar name={remarks[ob.virtualUserId] || ob.botName} color={ob.avatarColor} size={36} />
                      <span className="w-44 min-w-0 shrink-0 max-sm:flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-ink" data-contact-name>{remarks[ob.virtualUserId] || ob.botName}</span>
                          <Badge color="green">Orca</Badge>
                        </span>
                        <span className="block truncate text-xs text-ink-3">{ob.specialty ?? ob.roleTag ?? "专职研发 Bot"}</span>
                      </span>
                      <span className="hidden w-32 items-center gap-1.5 text-sm text-ink-2 sm:flex">
                        <span className={cn("inline-block size-[7px] rounded-full", ob.online ? "bg-[var(--dot-teal)]" : "bg-[var(--dot-gray)]")} aria-hidden />
                        {ob.online ? "在线" : "离线"}
                      </span>
                      <span className="hidden min-w-0 flex-1 truncate text-sm text-ink-3 md:block">
                        {[ob.hostName, !ob.isOwner && ob.ownerName ? `由 ${ob.ownerName} 授权` : null].filter(Boolean).join(" · ") || "—"}
                      </span>
                    </button>
                  </MemberCard>
                ))}
              </>
            )}
          </div>
        </Page>
        <LetterIndex letters={INDEX_LETTERS} available={groups.map((g) => g.letter)} />
      </div>
    </div>
  );
}
