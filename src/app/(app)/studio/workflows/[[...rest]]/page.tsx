import { redirect } from "next/navigation";
import { workflowHref } from "@/lib/workflow/href";

const encode = (segment: string) => {
  try {
    return encodeURIComponent(decodeURIComponent(segment));
  } catch {
    return encodeURIComponent(segment);
  }
};

/**
 * 工作流的旧地址 /studio/workflows/**：已发出的通知、消息卡片与书签还在用，跳到 /workflows 下的同一页，保留查询参数。
 * 用临时跳转：永久跳转会被浏览器一直记住，回退到旧版本后旧地址就打不开了。
 */
export default async function LegacyWorkflowsPage({ params, searchParams }: PageProps<"/studio/workflows/[[...rest]]">) {
  const { rest = [] } = await params;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) for (const v of [value ?? []].flat()) query.append(key, v);
  redirect([workflowHref(), ...rest.map(encode)].join("/") + (query.size ? `?${query}` : ""));
}
