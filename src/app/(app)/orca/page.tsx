import { redirect } from "next/navigation";
import { isAppEnabled, requireUser } from "@/lib/auth/dal";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { hasOrcaAdmin, hasOrcaView, hasPmsView, isOrcaSuperAdmin } from "@/lib/orca/guard";
import { hasPermission } from "@/lib/permissions";
import { db } from "@/lib/db";
import { listAccessibleBoundProjects, listWritableSpacesForUser } from "@/lib/orca/service";
import { listConvertibleBoundProjectsForUser } from "@/lib/orca/session-chat";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { OrcaWorkbench } from "@/components/orca/workbench/orca-workbench";
import { OrcaMemberHub } from "@/components/orca/orca-member-hub";

export const metadata = { title: "Orca 研发协同" };

export default async function OrcaPage() {
  const user = await requireUser();
  if (!(await isAppEnabled("orca"))) redirect("/app-disabled?app=orca");
  if (!hasOrcaView(user)) redirect(`/forbidden?p=${encodeURIComponent("orca:view")}`);

  // 权限分流：非 orca:admin 只能看到成员视角，绝不加载主机/桥节点等原始资产
  if (!hasOrcaAdmin(user)) {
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
