/**
 * 派单配置草稿的纯逻辑（客户端安全，供 TaskOrcaConfigBar 与各派单表单共用）。
 * 推送远端约定：草稿里的 pushRemoteName 只表示「用户显式选择的单次覆盖」，
 * null = 继承默认（绑定配置的 push 远端优先，其次才是检出自身的默认远端），提交时不传该字段。
 */
import type { OrcaExecutionMode, ProjectOrcaDispatchOptionsDTO } from "@/lib/orca/types";

export type OrcaDraftDispatchConfig = {
  targetRepoId: string;
  baseBranch: string;
  executionMode: OrcaExecutionMode;
  acceptanceNotes: string;
  /** 执行主机检出："auto" 由服务端自动优选 */
  hostSetupId: string | "auto";
  workMode: "BOT_LED" | "WORKER_DIRECT";
  /** 用户显式选择的单次 push 远端覆盖；null = 继承绑定/检出默认值 */
  pushRemoteName: string | null;
};

type HostOption = NonNullable<ProjectOrcaDispatchOptionsDTO["hostOptions"]>[number];

export function defaultOrcaDraftConfig(options: ProjectOrcaDispatchOptionsDTO | null): OrcaDraftDispatchConfig {
  const primary = options?.repos.find((r) => r.isPrimary) ?? options?.repos[0];
  return {
    targetRepoId: primary?.id ?? "",
    baseBranch: primary?.targetBranch ?? "main",
    executionMode: primary?.defaultExecutionMode ?? "PLAN_FIRST",
    acceptanceNotes: "",
    hostSetupId: "auto",
    workMode: options?.defaultWorkMode === "BOT_LED" && options.leadBotId ? "BOT_LED" : "WORKER_DIRECT",
    pushRemoteName: null,
  };
}

/** 当前草稿对应的主机检出选项："auto" 取服务端预选项 */
export function orcaDraftChosenHost(options: ProjectOrcaDispatchOptionsDTO | null, hostSetupId: string): HostOption | null {
  const hosts = options?.hostOptions ?? [];
  return (hostSetupId === "auto" ? hosts.find((h) => h.autoSelected) : hosts.find((h) => h.setupId === hostSetupId)) ?? null;
}

/** 切换主机检出：单次 push 远端覆盖随之清空，回到继承默认值（不同检出的远端集合不同） */
export function orcaDraftWithHost(value: OrcaDraftDispatchConfig, hostSetupId: string): OrcaDraftDispatchConfig {
  return { ...value, hostSetupId: hostSetupId || "auto", pushRemoteName: null };
}

/** 未覆盖时派单实际使用的 push 远端（仅用于展示）：绑定配置优先，其次检出自身默认远端 */
export function orcaDraftInheritedPushRemote(host: HostOption | null): string | null {
  return host?.defaultPushRemoteName ?? host?.pushRemoteName ?? null;
}

/** 提交给派单接口的 push 远端：仅用户显式选择时才传单次覆盖 */
export function orcaDraftPushRemoteOverride(config: Pick<OrcaDraftDispatchConfig, "pushRemoteName">): string | undefined {
  return config.pushRemoteName?.trim() || undefined;
}

/** 所选检出是否不具备继承的默认 push 远端（不显式改选就会被派单拒绝） */
export function orcaDraftInheritedPushRemoteMissing(host: HostOption | null): boolean {
  const inherited = orcaDraftInheritedPushRemote(host);
  return !!host && !!inherited && host.remotes.length > 0 && !host.remotes.includes(inherited);
}

/** 推送远端选择器是否展示：有多个远端可选，或唯一远端不是继承的默认远端（必须留出显式改选入口） */
export function orcaDraftShowsPushRemotePicker(host: HostOption | null): boolean {
  return !!host && (host.remotes.length > 1 || orcaDraftInheritedPushRemoteMissing(host));
}
