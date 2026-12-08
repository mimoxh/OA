import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { isAppEnabled, requireUser } from "@/lib/auth/dal";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { hasOrcaAdmin, hasOrcaView, hasPmsView, isOrcaSuperAdmin } from "@/lib/orca/guard";
import { hasPermission } from "@/lib/permissions";
import {
  listAccessibleBoundProjects,
  listBridgeNodesAndHosts,
  listRawBots,
  listRawRepos,
  listSessions,
  listWritableSpacesForUser,
} from "@/lib/orca/service";
import { listConvertibleBoundProjectsForUser } from "@/lib/orca/session-chat";
import { OrcaAdminWorkbench } from "@/components/orca/orca-admin-workbench";
import { OrcaMemberHub } from "@/components/orca/orca-member-hub";

export const metadata = { title: "Orca 研发协同" };

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

export default async function OrcaPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser();
  if (!(await isAppEnabled("orca"))) redirect("/app-disabled?app=orca");
  if (!hasOrcaView(user)) redirect(`/forbidden?p=${encodeURIComponent("orca:view")}`);

  // 权限分流：非 orca:admin 绝不加载或下发任何原始节点/主机/仓库池/Bot Items/未共享会话
  if (!hasOrcaAdmin(user)) {
    const projects = await listAccessibleBoundProjects(db, user);
    return <OrcaMemberHub projects={projects} />;
  }

  const sp = await searchParams;
  const rawTab = str(sp.tab);
  const initialTab = rawTab === "hosts" || rawTab === "repos" || rawTab === "bots" || rawTab === "sessions" ? rawTab : "hosts";
  const initialQuery = str(sp.q).trim();
  const initialSessionId = str(sp.session).trim() || null;

  const pmsReady = (await isAppEnabled("pms")) && hasPmsView(user);
  const loadManageableProjects = async () => {
    if (!pmsReady) return [];
    const pScope = await projectScopeWhere(db, user);
    const isSuper = isOrcaSuperAdmin(user);
    const hasPmsManage = hasPermission(user.permissions, "pms:manage");
    const rows = await db.project.findMany({
      where: pScope,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        code: true,
        name: true,
        ownerId: true,
        members: isSuper || hasPmsManage ? false : { where: { userId: user.id, role: "owner" }, select: { id: true } },
      },
    });
    return rows
      .filter((p) => isSuper || hasPmsManage || p.ownerId === user.id || (Array.isArray(p.members) && p.members.length > 0))
      .map((p) => ({ id: p.id, code: p.code, name: p.name }));
  };

  const [{ nodes, hosts }, repos, bots, sessionPage, sharedSessionCount, projects, convertibleProjects, writableSpaces] = await Promise.all([
    listBridgeNodesAndHosts(db, user),
    listRawRepos(db, user),
    listRawBots(db, user),
    listSessions(db, user, { limit: 60 }),
    db.orcaSession.count({ where: { sharedProjectId: { not: null } } }),
    loadManageableProjects(),
    listConvertibleBoundProjectsForUser(db, user),
    listWritableSpacesForUser(db, user),
  ]);

  return (
    <OrcaAdminWorkbench
      initialTab={initialTab}
      initialQuery={initialQuery}
      initialSessionId={initialSessionId}
      nodes={nodes}
      hosts={hosts}
      repos={repos}
      bots={bots}
      initialSessions={sessionPage.items}
      initialSessionTotal={sessionPage.total}
      initialSharedSessionCount={sharedSessionCount}
      projects={projects}
      convertibleProjects={convertibleProjects}
      writableSpaces={writableSpaces}
    />
  );
}
