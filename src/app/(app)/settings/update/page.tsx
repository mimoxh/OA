import { PackageCheck } from "lucide-react";
import { requirePermission } from "@/lib/auth/dal";
import { getUpdateStatus } from "@/lib/update/service";
import { UpdateCard } from "@/components/settings/update-card";
import { Page, PageHeader, TopBar } from "@/components/ui/page";

export const metadata = { title: "版本与更新" };

export default async function UpdatePage() {
  await requirePermission("settings:apps");
  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "版本与更新" }]} />
      <Page>
        <PageHeader
          icon={<PackageCheck strokeWidth={1.75} />}
          title="版本与更新"
          description="有新版本时会通知管理员。OA 不会自动更新，由管理员决定何时更新。"
        />
        <UpdateCard initial={await getUpdateStatus()} />
      </Page>
    </>
  );
}
