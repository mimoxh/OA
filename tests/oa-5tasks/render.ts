// 渲染真实页面（服务端组件 → 静态标记）：登录态来自 ../orca/v5-session，权限判断和查询都走真实代码。
// 用法：测试文件先 import "./setup-db"，紧接着 import 本文件。
import { setSessionUser } from "../orca/v5-session";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { parseHtml, type El } from "./support";

export { drainAfterTasks, loadCurrentUser, setSessionUser } from "../orca/v5-session";

const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, bfcacheId: "" };

export function renderNode(node: ReactNode, pathname = "/", search: Record<string, string> = {}): El {
  const withSearch = createElement(SearchParamsContext.Provider, { value: new URLSearchParams(search) }, node);
  const withPath = createElement(PathnameContext.Provider, { value: pathname }, withSearch);
  return parseHtml(renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router as never }, withPath)));
}

/** 以 userId 登录渲染一个动态路由页面 */
export async function renderPage<P extends { params: Promise<object>; searchParams: Promise<object> }>(
  userId: string,
  page: (props: P) => Promise<ReactNode>,
  at: { pathname: string; params?: Record<string, string>; search?: Record<string, string> },
): Promise<El> {
  setSessionUser(userId);
  try {
    const node = await page({ params: Promise.resolve(at.params ?? {}), searchParams: Promise.resolve(at.search ?? {}) } as unknown as P);
    return renderNode(node, at.pathname, at.search);
  } finally {
    setSessionUser(null);
  }
}
