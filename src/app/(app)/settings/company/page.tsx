import { Building2 } from "lucide-react";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth/dal";
import { COMPANY_NAME_MAX, getCompanyName } from "@/lib/company";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { CompanyForm } from "@/components/settings/company-form";

export default async function CompanyPage() {
  await requirePermission("settings:apps");
  const name = await getCompanyName(db);
  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "公司信息" }]} />
      <Page>
        <PageHeader icon={<Building2 strokeWidth={1.75} />} title="公司信息" description="公司名称印在审批单、采购单、销售单和拣货单的抬头。" />
        <CompanyForm name={name ?? ""} max={COMPANY_NAME_MAX} />
      </Page>
    </>
  );
}
