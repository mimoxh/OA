import { can, isAppEnabled, requireUser } from "@/lib/auth/dal";
import { canOpenBotSettings } from "@/lib/bots/settings";
import { db } from "@/lib/db";
import { hasUpdateFor } from "@/lib/update/service";
import { SettingsNav } from "@/components/settings/settings-nav";

export default async function SettingsLayout({ children }: LayoutProps<"/settings">) {
  const user = await requireUser();
  return (
    <div className="flex min-h-app">
      <SettingsNav
        permissions={user.permissions}
        bots={await canOpenBotSettings(db, user)}
        workflow={can(user, "workflow:manage") && (await isAppEnabled("workflow"))}
        updateAvailable={await hasUpdateFor(user.permissions)}
      />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
