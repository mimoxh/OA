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
 * 同一分组仍得到同一个键（分组 / 去重照常），但拿不到 installationId
 */
export function opaqueGroupKey(groupKey: string | null | undefined): string | null {
  return groupKey ? `grp_${createHash("sha256").update(groupKey).digest("hex").slice(0, 12)}` : null;
}
