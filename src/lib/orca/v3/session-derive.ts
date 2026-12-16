import "server-only";
import { createHash } from "node:crypto";
/** Orca v3 会话展示标题、群会话 key 与分支推导（纯函数）。 */

// 与 src/lib/orca/redact.ts 相同的宿主机路径识别范围；这里删除片段而不是替换占位符。
const WORKTREE_COMPOSITE_PATH_RE =
  /([A-Za-z0-9._-]{2,80}::)(?:\/[^\s"'`<>)\]]+|[A-Za-z]:[\\/][^\s"'`<>)\]]+|\\\\[^\s"'`<>)\]]+)/g;
const UNIX_HOST_PATH_RE =
  /(?<![A-Za-z0-9_.:/-])\/(?:Users|home|private\/(?:tmp|var)|tmp|var\/(?:folders|log|tmp|lib|run)|etc|root|Volumes|opt|mnt|Applications|Library|srv)(?:\/[^\s"'`<>)\]]*)?/g;
const WIN_DRIVE_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'`<>)\]]+/g;
const WIN_UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'`<>)\]]+/g;
const TILDE_HOME_PATH_RE = /(?<![A-Za-z0-9._/-])~\/[^\s"'`<>)\]]+/g;

/** 仅删除标题中的宿主机路径片段，保留其余自然语言；整题都是路径时回退到工作区/Bot · Agent。 */
export function deriveSessionTitle(
  raw: string | null | undefined,
  ctx: { worktreeName?: string | null; botName?: string | null; agent?: string | null; isHomeChat?: boolean | null },
): string {
  const title = (raw ?? "")
    .replace(WORKTREE_COMPOSITE_PATH_RE, "$1")
    .replace(UNIX_HOST_PATH_RE, "")
    .replace(WIN_DRIVE_PATH_RE, "")
    .replace(WIN_UNC_PATH_RE, "")
    .replace(TILDE_HOME_PATH_RE, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([，。；：、！？])/g, "$1")
    .trim();
  const genericBotChat = Boolean(ctx.botName) && title === `${ctx.botName} 对话` && ctx.isHomeChat !== true;
  if (title && !title.includes("[HOST_PATH]") && title.toLowerCase() !== "home" && !genericBotChat) return title;
  return `${ctx.botName ?? ctx.worktreeName ?? "Orca"} · ${ctx.agent ?? "Agent"}`;
}

/** bot-group-member-* 面板或“…组”文件夹工作区中的会话归为同一个群聊上下文。 */
export function deriveGroupKey(input: {
  installationId: string;
  orcaSessionId?: string | null;
  workspaceKey?: string | null;
  worktreeName?: string | null;
  groupName?: string | null;
  workspaceKind?: string | null;
  paneKey?: string | null;
  address?: string | null;
}): { groupKey: string | null; chatKind: "group" | null } {
  const pane = input.paneKey ?? input.address ?? "";
  const groupMember = Boolean(input.orcaSessionId?.startsWith("bot-group-member-")) || pane.includes("bot-group-member-");
  const folderGroup = Boolean(input.workspaceKind?.includes("folder")) && /组\s*$/u.test(input.worktreeName ?? input.groupName ?? "");
  if (!groupMember && !folderGroup) return { groupKey: null, chatKind: null };
  if (input.workspaceKey) return { groupKey: `${input.installationId}:group:${input.workspaceKey}`, chatKind: "group" };
  const name = input.groupName ?? input.worktreeName;
  return { groupKey: name ? `${input.installationId}:group:name:${name}` : `${input.installationId}:group:default`, chatKind: "group" };
}

export function deriveBranch(
  session: { branch?: string | null },
  worktree?: { branch?: string | null } | null,
): string | null {
  return session.branch ?? worktree?.branch ?? null;
}

/**
 * groupKey 形如 `<installationId>:group:…`，内嵌外部实例 id。给非节点接入人的 DTO 一律换成不可逆短哈希：
 * 同一分组仍得到同一个键（分组 / 去重照常），但拿不到 installationId。已是短哈希的键原样返回（幂等），
 * 因此同一分组无论经过几道脱敏、对哪类查看者，得到的都是同一个不透明键。
 */
export function opaqueGroupKey(groupKey: string | null | undefined): string | null {
  if (!groupKey) return null;
  return /^grp_[0-9a-f]{12}$/.test(groupKey) ? groupKey : `grp_${createHash("sha256").update(groupKey).digest("hex").slice(0, 12)}`;
}

/** groupKey 内嵌的来源实例 installationId（`<installationId>:group:…`）；不是该形态时返回 null。 */
export function groupKeyInstallationId(groupKey: string | null | undefined): string | null {
  const at = groupKey ? groupKey.indexOf(":group:") : -1;
  return at > 0 ? groupKey!.slice(0, at) : null;
}

/**
 * 必须换成不透明短哈希的 groupKey 集合（按分组整体判定，同组多条会话结论一致）：
 * 组内任一会话的来源实例已失效（stale）或不属于查看者、任一会话落在他人主机上，或键里内嵌的 installationId
 * 解析不到查看者自有的有效实例（实例已删除 / 已失效 / 属于他人）。
 * rows 必须是分组的完整会话集合（由 loadOpaqueGroupKeys 按键从库里解析），不能是搜索 / 分页 / 折叠过滤后的子集，
 * 否则同一分组会随过滤条件在原始键与短哈希之间跳变。
 */
export function groupKeysToOpaque(
  rows: readonly { groupKey: string | null; instanceId: string | null; hostId?: string | null }[],
  ctx: {
    staleInstanceIds: ReadonlySet<string>;
    /** installationId -> 现存 OrcaInstance.id */
    instanceIdByInstallation: ReadonlyMap<string, string>;
    ownedInstanceIds: ReadonlySet<string>;
    /** 传入时，落在他人主机上的会话同样让整组脱敏（与会话列表按行所在主机脱敏同口径） */
    ownedHostIds?: ReadonlySet<string>;
  },
): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    if (!row.groupKey || out.has(row.groupKey)) continue;
    if (row.instanceId && (ctx.staleInstanceIds.has(row.instanceId) || !ctx.ownedInstanceIds.has(row.instanceId))) {
      out.add(row.groupKey);
      continue;
    }
    if (ctx.ownedHostIds && row.hostId && !ctx.ownedHostIds.has(row.hostId)) {
      out.add(row.groupKey);
      continue;
    }
    const installationId = groupKeyInstallationId(row.groupKey);
    if (!installationId) continue;
    const sourceInstanceId = ctx.instanceIdByInstallation.get(installationId);
    if (!sourceInstanceId || ctx.staleInstanceIds.has(sourceInstanceId) || !ctx.ownedInstanceIds.has(sourceInstanceId)) out.add(row.groupKey);
  }
  return out;
}
