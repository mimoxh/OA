import { redirect } from "next/navigation";
import { studioRedirect } from "@/lib/ai/studio/legacy-route";

/**
 * 「AI 协作中心」已拆到收件箱与设置，这里只负责跳转；权限由目标页面判断。
 * 用临时跳转：永久跳转会被浏览器一直记住，回退到旧版本后旧地址就打不开了。
 */
export default async function LegacyStudioPage({ searchParams }: PageProps<"/studio">) {
  redirect(studioRedirect(await searchParams));
}
