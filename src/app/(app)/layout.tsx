import { appearance } from "@/lib/profile-background/appearance";
import { Wallpaper } from "@/components/settings/appearance";
import { getEnabledApps, requireUser } from "@/lib/auth/dal";
import { AppRail } from "@/components/shell/app-rail";
import { CommandPalette } from "@/components/shell/command-palette";
import { RealtimeProvider } from "@/components/realtime/provider";
import { CallOverlay } from "@/components/call/call-overlay";
import { DesktopTopBar } from "@/components/desktop/desktop-topbar";
import { DesktopShell } from "@/components/shell/topbar-search";
import { isDesktopRequest } from "@/lib/desktop";
import { getRailData } from "@/lib/shell/rail";
import { hasUpdateFor } from "@/lib/update/service";
import { hasPermission } from "@/lib/permissions";
import { AiStudioProvider } from "@/components/ai-studio/studio-provider";
import { AiStudioPanel } from "@/components/ai-studio/studio-panel";
import { BrowserProvider } from "@/components/browser/browser-store";
import { AppContentFrame } from "@/components/browser/browser-workspace";
import { ContextMenuHost } from "@/components/ui/context-menu";
import { Suspense } from "react";

export default async function AppLayout({ children }: LayoutProps<"/">) {
  const user = await requireUser();
  const enabled = await getEnabledApps();
  const enabledApps = [...enabled];
  const [desktop, rail, updateAvailable] = await Promise.all([isDesktopRequest(), getRailData(user, enabled), hasUpdateFor(user.permissions)]);
  const shellUser = {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarColor: user.avatarColor,
    roleName: user.roleName,
    permissions: user.permissions,
  };
  const me = { id: user.id, name: user.name, avatarColor: user.avatarColor };
  return (
    <RealtimeProvider meId={user.id}>
      <BrowserProvider userId={user.id} railPins={user.railPins}>
        <AiStudioProvider enabled={hasPermission(user.permissions, "ai:use")}>
          <DesktopShell desktop={desktop}>
            {/* 手机布局 body 已有 padding-top: var(--sat)，外层再占满 100vh 会让整页多出状态栏高度的滚动距离（聊天页底部空白）；
                桌面端采用 Linear 式单层极简外框（可定制背景 + 右侧单层玻璃主画布） */}
            <div
              data-oa-shell=""
              className={
                desktop
                  ? "flex h-screen overflow-hidden pt-(--titlebar-h)"
                  : "flex min-h-screen md:h-screen md:overflow-hidden max-md:min-h-[calc(100dvh-var(--sat))]"
              }
            >
              <Wallpaper settings={await appearance(user.id)} />
              {desktop && <style>{":root{--titlebar-h:40px;--frame-top:4px}"}</style>}
              {/* 沉浸式状态栏的底色：页面滚动时内容不从状态栏图标下面透出来；全屏浮层（z-40 起）盖在它上面 */}
              <div aria-hidden className="pointer-events-none fixed inset-x-0 top-0 z-[25] h-[var(--sat)] bg-canvas md:hidden" />
              <AppRail
                user={shellUser}
                enabledApps={enabledApps}
                railPins={user.railPins}
                railOrder={user.railOrder}
                railMore={rail.more}
                projects={rail.projects}
                recentDocs={rail.recentDocs}
                showOrca={rail.showOrca}
                updateAvailable={updateAvailable}
              />
              {desktop && <DesktopTopBar />}
              {/* 主内容区 + Keep-Alive 内置浏览器画布层（桌面端自行滚动，不挤占顶栏和窗口按钮） */}
              <AppContentFrame desktop={desktop}>{children}</AppContentFrame>
              {/* 全局 AI Studio：桌面端右侧常驻侧栏（挤压主画布），手机布局为底部全高抽屉 */}
              <Suspense fallback={null}>
                <AiStudioPanel me={me} />
              </Suspense>
              <CommandPalette permissions={user.permissions} enabledApps={enabledApps} showOrca={rail.showOrca} />
              <CallOverlay me={me} />
              <ContextMenuHost />
            </div>
          </DesktopShell>
        </AiStudioProvider>
      </BrowserProvider>
    </RealtimeProvider>
  );
}
