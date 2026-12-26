import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { isMobileRequest } from "@/lib/mobile";
import { DesktopDragStrip } from "@/components/desktop/window-controls";
import { LoginForm } from "./login-form";

export const metadata = { title: "登录" };

/** 演示种子数据固定包含该账号，用它判断是否展示演示账号提示 */
const DEMO_ADMIN_EMAIL = "admin@demo.com";

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  if (await getCurrentUser()) redirect("/messages");
  if ((await db.user.count()) === 0) redirect("/setup");
  const demo = !!(await db.user.findUnique({ where: { email: DEMO_ADMIN_EMAIL }, select: { id: true } }));
  const sp = await searchParams;
  const next = typeof sp.next === "string" ? sp.next : "/messages";
  const inApp = await isMobileRequest();
  return (
    <div className="flex min-h-screen items-center justify-center bg-sidebar px-4">
      <DesktopDragStrip />
      <div className="w-full max-w-[380px]">
        <div className="mb-7 text-center">
          <div
            className="mx-auto mb-4 flex size-11 items-center justify-center rounded-[12px] text-[18px] font-semibold text-white"
            style={{
              background: "var(--obsidian-surface)",
              boxShadow: "var(--obsidian-rim), var(--obsidian-shadow)",
            }}
          >
            协
          </div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">登录协作空间</h1>
          <p className="mt-1.5 text-[13.5px] text-ink-3">文档 · OA · CRM · ERP · WMS · TMS · PMS</p>
        </div>
        <LoginForm next={next} demo={demo} />
        {demo && (
          <div className="mt-5 rounded-[10px] border border-line bg-canvas p-3.5 text-[12px] leading-relaxed text-ink-2">
            <div className="mb-1.5 font-medium text-ink">演示账号（密码均为 <span className="font-mono tabular-nums">123456</span>）</div>
            <div className="space-y-0.5 font-mono text-[11.5px] text-ink-2">
              <div>admin@demo.com · 管理员</div>
              <div>sales@demo.com · 销售 ｜ buyer@demo.com · 采购</div>
              <div>wh@demo.com · 仓管 ｜ dispatch@demo.com · 调度</div>
              <div>pm@demo.com · 项目经理 ｜ finance@demo.com · 财务</div>
            </div>
          </div>
        )}
        {!inApp && (
          <div className="mt-5 text-center text-[13px]">
            <Link href="/download/android" prefetch={false} className="text-ink-3 transition-colors duration-instant hover:text-ink hover:underline" data-android-download-link>
              下载 Android App
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
