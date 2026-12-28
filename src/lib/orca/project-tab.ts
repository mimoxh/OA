/** 项目「代码与 Orca」按查看者裁剪：普通成员只拿到被共享的内容。在服务端裁好再交给页面，浏览器收不到 Bot 与主机信息。 */
import type { ProjectOrcaDispatchOptionsDTO, ProjectOrcaSummaryDTO } from "./types";

export type ProjectOrcaTabView = {
  /** team：管理者或被授权使用本项目 Bot 的人；shared：普通成员，只看共享内容 */
  audience: "team" | "shared";
  /** 右侧是否有派单列：手里至少有一个能用的 Bot，或能管理本项目的 Orca */
  canDispatch: boolean;
  summary: ProjectOrcaSummaryDTO;
};

/** 随项目页发给浏览器的派单候选：手里没有本项目可用 Bot 的人派不了单，候选主机一并去掉 */
export function pageDispatchOptions(options: ProjectOrcaDispatchOptionsDTO | null): ProjectOrcaDispatchOptionsDTO | null {
  return options && options.bots.length === 0 ? { ...options, hostOptions: [] } : options;
}

export function projectOrcaTabView(summary: ProjectOrcaSummaryDTO, opts: { hasUsableBot?: boolean } = {}): ProjectOrcaTabView {
  if (summary.canManage || summary.isAdmin || summary.bots.length > 0) return { audience: "team", canDispatch: true, summary };
  return {
    audience: "shared",
    canDispatch: Boolean(opts.hasUsableBot),
    summary: {
      enabled: summary.enabled,
      showTab: summary.showTab,
      canManage: false,
      isAdmin: false,
      connected: summary.connected,
      bindings: [],
      bots: [],
      sharedSessions: summary.sharedSessions.map((s) => ({ ...s, botId: null, botName: null, hostId: null, hostName: null, worktreeName: null })),
    },
  };
}
