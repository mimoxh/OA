import { workflowHref, workflowRunsHref } from "@/lib/workflow/href";

/**
 * 手机端「返回」= 退到上一级页面（不是浏览器历史后退）。所有返回入口（Android 返回键、顶栏返回、页面内返回）共用这里的层级表。
 *
 *   会话 /messages/:id → 消息列表；审批详情 → 审批列表；项目任务（?task=）→ 项目；项目 → 项目列表；
 *   模块页（模块首页 / 模块下的列表页）→ 工作台；/me/* → 我的；一级标签页 → 退到后台（null）。
 */
export const TAB_ROOTS = ["/messages", "/contacts", "/work", "/me"] as const;

export function isTabRoot(pathname: string) {
  return (TAB_ROOTS as readonly string[]).includes(pathname);
}

/** 业务模块首页（手机上是模块概览 + 子页面入口宫格） */
const MODULE_ROOTS = ["/oa", "/crm", "/erp", "/finance", "/wms", "/tms", "/pms", "/docs", "/orca"];

/** 层级不是“去掉最后一段”的页面 */
const SPECIAL: [pattern: RegExp, parents: string[]][] = [
  [/^\/messages\/[^/]+$/, ["/messages"]],
  [/^\/me\/notifications\/guide$/, ["/me/notifications"]],
  [/^\/me\/.+$/, ["/me"]],
  [/^\/settings$/, ["/me"]],
  [/^\/settings\/[^/]+$/, ["/settings", "/me"]],
  [/^\/inbox$/, ["/work"]],
  // 工作台与协作中心都有入口
  [/^\/workflows$/, ["/work", "/studio"]],
  [/^\/workflows\/[^/]+$/, [workflowHref()]],
  [/^\/pms\/projects$/, ["/pms"]],
  [/^\/pms\/projects\/[^/]+$/, ["/pms", "/work"]],
  // 统一任务中心 → PMS 首页；任务永久链接 → 任务中心（也接受从「我的任务」或项目列表进入后退回去）
  [/^\/pms\/tasks$/, ["/pms", "/work"]],
  [/^\/pms\/tasks\/[^/]+$/, ["/pms/tasks", "/pms/my-tasks", "/pms"]],
  [/^\/docs\/(trash|graph)$/, ["/docs"]],
  [/^\/docs\/[^/]+$/, ["/docs", "/work"]],
];

function split(href: string): { path: string; params: URLSearchParams } {
  const i = href.indexOf("?");
  const raw = i < 0 ? href : href.slice(0, i);
  const path = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
  return { path: path || "/", params: new URLSearchParams(i < 0 ? "" : href.slice(i + 1)) };
}

/**
 * 可接受的上一级页面，第一个是默认去处。返回 null 表示已是一级页面（App 内退到后台）。
 * 模块下的列表页默认回工作台；如果是从模块首页的入口进来的，也接受回到模块首页。
 */
export function parentRoutes(href: string): string[] | null {
  const { path, params } = split(href);
  // 通讯录里打开了某个人的资料：先回到列表（保留搜索），再退就是一级页面
  if (path === "/contacts" && params.get("member")) {
    params.delete("member");
    const qs = params.toString();
    return [qs ? `${path}?${qs}` : path];
  }
  if (path === "/login" || path === "/" || isTabRoot(path)) return null;
  const task = params.get("task");
  if (task && hasTaskDrawer(path)) {
    // 回到项目 / 任务中心时保留视图等参数（交付物定位参数跟着任务抽屉一起关掉）
    params.delete("task");
    params.delete("deliverable");
    const qs = params.toString();
    return [qs ? `${path}?${qs}` : path];
  }
  for (const [re, parents] of SPECIAL) if (re.test(path)) return parents;
  // 从运行记录列表进来的，退回列表
  const run = /^\/workflows\/([^/]+)\/runs\/[^/]+$/.exec(path);
  if (run) return [workflowHref(run[1]), workflowRunsHref(run[1]), workflowHref()];
  if (MODULE_ROOTS.includes(path)) return ["/work"];
  const segs = path.split("/").filter(Boolean);
  if (segs.length === 2 && MODULE_ROOTS.includes(`/${segs[0]}`)) return ["/work", `/${segs[0]}`];
  if (segs.length > 2) {
    // 详情 / 新建 / 编辑：/erp/purchase/:id/edit → /erp/purchase/:id；/oa/approvals/:id → /oa/approvals
    return [`/${segs.slice(0, -1).join("/")}`];
  }
  return ["/work"];
}

/** 默认的上一级页面 */
export function parentRoute(href: string): string | null {
  return parentRoutes(href)?.[0] ?? null;
}

/** 页面上以 ?task=<id> 打开任务抽屉的页面：项目页、统一任务中心、我的任务 */
function hasTaskDrawer(path: string): boolean {
  return /^\/pms\/projects\/[^/]+$/.test(path) || path === "/pms/tasks" || path === "/pms/my-tasks";
}

/** 导航记录里用来比较“是不是同一页”的键：路径 + 决定页面层级的参数（任务抽屉的 task、通讯录的 member） */
export function routeKey(href: string): string {
  const { path, params } = split(href);
  const task = params.get("task");
  const member = path === "/contacts" ? params.get("member") : null;
  if (member) return `${path}?member=${member}`;
  return task && hasTaskDrawer(path) ? `${path}?task=${task}` : path;
}

export type BackAction = { kind: "exit" } | { kind: "history" } | { kind: "replace"; href: string };

/**
 * 返回该怎么做：
 * - 一级页面 → exit（App 退到后台；浏览器里不处理）；
 * - 记录里的上一页正好是可接受的上一级 → history（router.back，保留上一级的滚动位置与筛选参数）；
 * - 其他情况（从通知深链进入、从别的模块跳过来）→ replace 到默认上一级，不回到无关页面。
 */
export function resolveBack(current: string, stack: readonly string[]): BackAction {
  const parents = parentRoutes(current);
  if (!parents) return { kind: "exit" };
  const prev = stack.length > 1 ? stack[stack.length - 2] : null;
  if (prev && parents.some((p) => routeKey(p) === routeKey(prev))) return { kind: "history" };
  return { kind: "replace", href: parents[0] };
}
