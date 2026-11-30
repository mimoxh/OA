import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/dal";
import { firstAdminPage } from "@/lib/permissions";

export default async function SettingsIndex() {
  const user = await requireUser();
  redirect(firstAdminPage(user.permissions) ?? "/settings/profile");
}
