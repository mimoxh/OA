import { redirect } from "next/navigation";
import { isAppEnabled, requireUser } from "@/lib/auth/dal";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { hasOrcaView, hasPmsView, isOrcaSuperAdmin } from "@/lib/orca/guard";
import { loadOwnershipScope } from "@/lib/orca/ownership";
import { hasPermission } from "@/lib/permissions";
import { db } from "@/lib/db";
import { listAccessibleBoundProjects, listWritableSpacesForUser } from "@/lib/orca/service";
import { listConvertibleBoundProjectsForUser } from "@/lib/orca/session-chat";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { resolveBoundProjectRedirect } from "@/lib/orca/v3/bound-project-redirect";
import { resolveLegacyBotChatRedirect } from "@/lib/orca/v3/legacy-redirect";
import { OrcaWorkbench } from "@/components/orca/workbench/orca-workbench";
import { OrcaMemberHub } from "@/components/orca/orca-member-hub";

export const metadata = { title: "Orca 研发协同" };

export default async function OrcaPage({ searchParams }: PageProps<"/orca">) {
  const user = await requireUser();
  if (!(await isAppEnabled("orca"))) redirect("/app-disabled?app=orca");
  // v5 Module 5：旧版「Bot 会话」深链重定向到 /messages 原生会话（无可闪旧 UI）
  const sp = await searchParams;
  const legacyTarget = await resolveLegacyBotChatRedirect(db, user, sp);
  if (legacyTarget) redirect(legacyTarget);
  // 已绑定 OA 项目的仓库：详情并进了项目应用的「代码与 Orca」
  const boundTarget = await resolveBoundProjectRedirect(db, user, sp);
  if (boundTarget) redirect(boundTarget);
  // v5 严格按用户所有权：拥有桥资产 / Bot（含被授权）的用户进入所有者投影工作台；
  // 纯成员（无资产）保留成员中心（成员规则共享内容）；零资产零共享即空态，绝不见他人数据。
  const ownership = await loadOwnershipScope(db, user);
  const isOwner = ownership.ownedNodeIds.size > 0 || ownership.botIds.size > 0;
  if (!isOwner) {
    if (!hasOrcaView(user)) redirect(`/forbidden?p=${encodeURIComponent("orca:view")}`);
    const [projects, overview] = await Promise.all([
      listAccessibleBoundProjects(db, user),
      loadOrcaOverview(db, user).catch(() => null),
    ]);
    return <OrcaMemberHub projects={projects} overview={overview} />;
  }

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

  const [initialOverview, projects, convertibleProjects, writableSpaces] = await Promise.all([
    loadOrcaOverview(db, user).catch(() => null),
    loadManageableProjects(),
    listConvertibleBoundProjectsForUser(db, user),
    listWritableSpacesForUser(db, user),
  ]);

  return (
    <OrcaWorkbench
      initialOverview={initialOverview}
      options={{ projects, convertibleProjects, writableSpaces }}
    />
  );
}
