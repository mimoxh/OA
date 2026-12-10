/**
 * Orca v4 任务编号被动文本识别（不依赖 next/*）。
 *
 * 安全红线：
 * 1. 前缀必须精确匹配真实存在的 OA 项目编号（或独立任务前缀 TSK），自然排除 UTF-8 / GPT-4 / SHA-256 等误判；
 * 2. 查询严格并入 taskVisibleWhere(client, user) 且检查 PMS 启用与 pms:view；
 * 3. 无权访问的任务与不存在的任务返回完全相同的结果（均不出现），绝不提供探测接口。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { getTaskHref } from "@/lib/pms/links";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { STANDALONE_TASK_CODE_PREFIX, taskCode } from "@/lib/pms/task-project";
import { hasPmsView, isPmsAppEnabled, type OrcaActor } from "../guard";

export type TaskMentionMatch = {
  code: string;
  taskId: string;
  title: string;
  status: string;
  projectId: string | null;
  href: string;
};

export type TaskCodeCandidate = {
  code: string;
  prefix: string;
  no: number;
};

const TASK_CODE_CANDIDATE_RE =
  /(?<![A-Za-z0-9-])([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)-(\d{1,9})(?![A-Za-z0-9-])/g;

const MAX_CANDIDATES = 20;

/** 从任意文本中提取合法的任务编号候选（前缀转大写、去重、最多 20 个）。 */
export function extractTaskCodeCandidates(text: string): TaskCodeCandidate[] {
  if (!text || typeof text !== "string") return [];
  const out: TaskCodeCandidate[] = [];
  const seen = new Set<string>();
  TASK_CODE_CANDIDATE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TASK_CODE_CANDIDATE_RE.exec(text)) !== null) {
    const prefix = m[1].toUpperCase();
    const no = Number(m[2]);
    if (!Number.isSafeInteger(no) || no < 1 || no > 999_999_999) continue;
    const code = `${prefix}-${no}`;
    if (seen.has(code)) continue;
    seen.add(code);
    out.push({ code, prefix, no });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/** 按候选列表精确查询当前用户可见的 OA 任务（不可见与不存在返回完全相同结果）。 */
export async function resolveTaskCandidates(
  client: DbClient,
  user: OrcaActor,
  candidates: readonly TaskCodeCandidate[],
  opts: { projectIds?: string[] } = {},
): Promise<TaskMentionMatch[]> {
  if (candidates.length === 0) return [];
  if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) return [];

  const orClauses: Prisma.TaskWhereInput[] = candidates.map((c) =>
    c.prefix === STANDALONE_TASK_CODE_PREFIX
      ? { projectId: null, no: c.no }
      : { project: { code: c.prefix }, no: c.no },
  );

  const visibleWhere = await taskVisibleWhere(client, user);
  const andClauses: Prisma.TaskWhereInput[] = [visibleWhere, { OR: orClauses }];
  if (opts.projectIds && opts.projectIds.length > 0) {
    andClauses.push({ projectId: { in: opts.projectIds } });
  }

  const rows = await client.task.findMany({
    where: { AND: andClauses },
    select: {
      id: true,
      no: true,
      title: true,
      status: true,
      projectId: true,
      project: { select: { code: true } },
    },
    take: MAX_CANDIDATES * 2,
  });

  const byUpperCode = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const code = taskCode(r).toUpperCase();
    if (!byUpperCode.has(code)) byUpperCode.set(code, r);
  }

  const matches: TaskMentionMatch[] = [];
  for (const c of candidates) {
    const row = byUpperCode.get(c.code);
    if (!row) continue;
    matches.push({
      code: taskCode(row),
      taskId: row.id,
      title: row.title,
      status: row.status,
      projectId: row.projectId,
      href: getTaskHref({ id: row.id, projectId: row.projectId }),
    });
  }
  return matches;
}

/** 从正文文本中识别当前用户可见的 OA 任务编号。 */
export async function resolveTaskMentions(
  client: DbClient,
  user: OrcaActor,
  text: string,
  opts: { projectIds?: string[] } = {},
): Promise<TaskMentionMatch[]> {
  const candidates = extractTaskCodeCandidates(text);
  return resolveTaskCandidates(client, user, candidates, opts);
}

/** 解析逗号分隔或数组形式的任务编号列表（供 task-picker?codes= 使用）。 */
export async function resolveTaskCodes(
  client: DbClient,
  user: OrcaActor,
  rawCodes: string | readonly string[],
  opts: { projectIds?: string[] } = {},
): Promise<TaskMentionMatch[]> {
  const text = Array.isArray(rawCodes) ? rawCodes.join(" ") : String(rawCodes ?? "");
  return resolveTaskMentions(client, user, text, opts);
}
