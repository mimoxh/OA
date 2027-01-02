/**
 * 内置 AI 的主动发消息 / 定时任务工具（聊天中由模型调用，以提问人的身份校验；不受 Agent「内置工具」勾选影响）：
 * - send_im_message：白名单目标 + 已开启 + 提问人已获授权 → 直接发送；否则提问人自己能发的目标 → 本人开启了发消息免确认时直接发送并留回执，
 *   没开启或超过每分钟上限时生成「发送消息」待确认卡片；其余拒绝；
 * - schedule_im_reminder：给提问人自己建个人定时任务（默认，不要求开启主动推送）；白名单目标且提问人是助手管理员 → 直接建共享任务；
 *   其余群聊（提问人在群内）/ 同事私聊（提问人是助手管理员）→ 生成「创建定时任务」待确认卡片，确认后创建并启用；
 * - list / update / delete_im_reminders：只能看到 / 修改当前助手下提问人可见、可编辑的任务；
 * - schedule_followup_reminder：只在定时任务执行中提供（见 ./agent-proactive-scheduler）。
 * Hermes 助手不提供这些工具的实现（Hermes 走 MCP 主动推送）。
 */
import type { AiAgentProactiveTarget } from "@/generated/prisma/client";
import { PushDenied } from "@/lib/bots/push";
import { composePushText, PUSH_CONTENT_MAX, PUSH_TITLE_MAX, type PushTargetKind } from "@/lib/bots/push-shared";
import { executeTrusted } from "./actions/gateway";
import { actionDef } from "./actions/registry";
import { canManageAgent } from "./admin";
import { createDraftCard } from "./drafts";
import { isAgentVisibleTo, loadAiViewer, type AiViewer } from "./visibility";
import { ToolDenied, type AiToolContext } from "./tools/context";
import {
  agentUsable,
  askerTarget,
  assertTaskCaps,
  auditProactive,
  confirmedTaskTarget,
  createFollowUpTask,
  createProactiveTask,
  deleteProactiveTask,
  deliverProactive,
  deniedAction,
  describeTargets,
  executeSendMessageDraft,
  isBuiltinAgent,
  loadConfig,
  loadProactiveAgentByBot,
  normalizeSchedule,
  proactiveTaskSchema,
  proactiveTaskViews,
  requireAgentReady,
  setProactiveTaskEnabled,
  updateProactiveTask,
  visibleTasksWhere,
  whitelistTarget,
  type ProactiveAgent,
  type ProactiveTaskInput,
  type ReminderDraftPayload,
  type SendMessageDraftPayload,
} from "./agent-proactive";
import {
  describeSchedule,
  formatZoned,
  PROACTIVE_DEFAULT_TIMEZONE,
  PROACTIVE_NAME_MAX,
  PROACTIVE_PROMPT_MAX,
  PROACTIVE_SCHEDULE_KINDS,
  PROACTIVE_STATUS_META,
  parseWeekdays,
  type ProactiveRunStatus,
  type ProactiveScheduleKind,
  type ProactiveTaskView,
} from "./agent-proactive-shared";

type Args = Record<string, unknown>;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : typeof v === "number" ? String(v) : "");
const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();

const DEFAULT_ALIASES = new Set(["default", "默认", "默认目标"]);
const SELF_ALIASES = new Set(["我", "自己", "我自己", "me", "self", "与我的私聊", "我的私聊", "私聊我", "提问人"]);
const HERE_ALIASES = new Set(["这里", "此处", "本群", "这个群", "当前群", "当前群聊", "当前会话", "本会话", "here", "current"]);

type Config = Awaited<ReturnType<typeof loadConfig>>;
type ChatAgentCtx = { agent: ProactiveAgent; asker: AiViewer; config: Config };

async function chatAgentContext(ctx: AiToolContext): Promise<ChatAgentCtx> {
  const chat = ctx.chat;
  if (!chat) throw new ToolDenied("只能在聊天中使用该工具");
  const agent = await loadProactiveAgentByBot(ctx.client, chat.botUserId);
  if (!agent) throw new ToolDenied("当前会话中的助手不存在");
  if (!isBuiltinAgent(agent)) throw new ToolDenied("Hermes 助手请使用 OA MCP 的 send_message 主动推送工具");
  if (!agentUsable(agent)) throw new ToolDenied(`助手「${agent.botUser.name}」已停用`);
  const asker = await loadAiViewer(ctx.client, ctx.user.id);
  if (!asker) throw new ToolDenied("当前账号不可用");
  // isAgentVisibleTo 同时要求 ai:use；私有助手只对创建者可见
  if (!isAgentVisibleTo(agent, asker)) throw new ToolDenied(`你无权使用助手「${agent.botUser.name}」`);
  return { agent, asker, config: await loadConfig(ctx.client, agent.id) };
}

type Resolved = { kind: PushTargetKind; refId: string; label: string; row: AiAgentProactiveTarget | null };

const stripPrefix = (s: string) =>
  s
    .replace(/^(私聊|群聊|群)[:：]\s*/, "")
    .replace(/^与\s*(.+?)\s*的私聊$/, "$1")
    .trim();

/** 解析模型给的 target：白名单 targetId / 名称、「我」、「本群」、群 id / 名称（提问人所在的群）、同事 id / 姓名 */
async function resolveTarget(ctx: AiToolContext, c: ChatAgentCtx, raw: string, emptyMeansSelf = false): Promise<Resolved> {
  const { client } = ctx;
  const rows = c.config?.targets ?? [];
  const attach = (kind: PushTargetKind, refId: string) => rows.find((r) => r.kind === (kind === "dm" ? "DM" : "GROUP") && r.refId === refId) ?? null;
  const self = (): Resolved => ({ kind: "dm", refId: c.asker.id, label: "与你的私聊", row: attach("dm", c.asker.id) });
  const wanted = raw.trim();

  if (!wanted && emptyMeansSelf) return self();
  if (!wanted || DEFAULT_ALIASES.has(wanted.toLowerCase())) {
    const def = c.config?.enabled ? (rows.find((r) => r.isDefault) ?? (rows.length === 1 ? rows[0] : null)) : null;
    if (!def) return self();
    const [view] = await describeTargets(client, [def], c.agent, c.asker.id);
    return { kind: view.kind, refId: def.refId, label: view.label, row: def };
  }
  if (SELF_ALIASES.has(wanted.toLowerCase())) return self();
  if (HERE_ALIASES.has(wanted.toLowerCase())) {
    const conv = await client.conversation.findUnique({ where: { id: ctx.chat!.conversationId }, select: { id: true, type: true, name: true } });
    if (conv?.type === "GROUP") return { kind: "group", refId: conv.id, label: `群聊：${conv.name || "未命名群聊"}`, row: attach("group", conv.id) };
    return self();
  }

  if (rows.length) {
    const views = await describeTargets(client, rows, c.agent, c.asker.id);
    const n = norm(wanted);
    const hits = views.filter(
      (v) => v.targetId === wanted || v.refId === wanted || v.conversationId === wanted || [v.label, v.name, `与${v.name}的私聊`].some((x) => norm(x) === n),
    );
    if (hits.length === 1) return { kind: hits[0].kind, refId: hits[0].refId, label: hits[0].label, row: rows.find((r) => r.id === hits[0].targetId)! };
  }

  const name = stripPrefix(wanted);
  const groupById = await client.conversation.findUnique({ where: { id: wanted }, select: { id: true, type: true, name: true } });
  if (groupById?.type === "GROUP") return { kind: "group", refId: groupById.id, label: `群聊：${groupById.name || "未命名群聊"}`, row: attach("group", groupById.id) };
  const userById = await client.user.findUnique({ where: { id: wanted }, select: { id: true, name: true, isBot: true } });
  if (userById && !userById.isBot) return userById.id === c.asker.id ? self() : { kind: "dm", refId: userById.id, label: `私聊：${userById.name}`, row: attach("dm", userById.id) };

  const groups = await client.conversation.findMany({
    where: { type: "GROUP", name, members: { some: { userId: c.asker.id } } },
    take: 3,
    select: { id: true, name: true },
  });
  const users = await client.user.findMany({ where: { name, active: true, isBot: false }, take: 3, select: { id: true, name: true, department: { select: { name: true } } } });
  if (groups.length + users.length > 1) {
    const list = [...groups.map((g) => `群聊「${g.name}」`), ...users.map((u) => (u.department ? `${u.name}（${u.department.name}）` : u.name))].join("、");
    throw new ToolDenied(`目标「${wanted}」匹配到多个：${list}，请向用户确认`);
  }
  if (groups.length === 1) return { kind: "group", refId: groups[0].id, label: `群聊：${groups[0].name}`, row: attach("group", groups[0].id) };
  if (users.length === 1) return users[0].id === c.asker.id ? self() : { kind: "dm", refId: users[0].id, label: `私聊：${users[0].name}`, row: attach("dm", users[0].id) };
  const whitelist = c.config?.enabled && rows.length ? `；白名单目标：${(await describeTargets(client, rows, c.agent, c.asker.id)).map((v) => v.label).join("、")}` : "";
  throw new ToolDenied(`没有找到目标「${wanted}」。可以填「我」（与提问人的私聊）、「本群」、提问人所在群的群名或同事姓名${whitelist}`);
}

const denied = (e: unknown): never => {
  if (e instanceof PushDenied) throw new ToolDenied(e.message);
  throw e;
};

/**
 * 本人为「发消息」开启了免确认时直接以助手身份发出，回执与限频都走网关：回执是带 actionName 的已执行草稿，按它计入每分钟次数。
 * 不适用时返回 null；次数用完时返回 notice，改发待确认卡。定时巡检不会走到这里。
 */
async function sendTrusted(ctx: AiToolContext, p: SendMessageDraftPayload): Promise<{ sent: unknown } | { notice: string } | null> {
  const def = actionDef("im_send_message");
  if (!def || def.access !== "write") return null;
  const trusted = await executeTrusted(
    ctx,
    { ...def, execute: async (c) => ({ result: await executeSendMessageDraft(c, p, ctx.now, "按免确认设置") }) },
    {
      risk: "L2",
      payload: p,
      preview: {
        title: p.title,
        summary: p.content.length > 300 ? `${p.content.slice(0, 299)}…` : p.content,
        fields: [
          { label: "发送到", value: p.targetLabel },
          { label: "发送身份", value: `${p.agentName}（助手）` },
        ],
      },
      context: { entityType: "conversation", entityId: p.targetKind === "group" ? p.refId : null },
    },
  );
  return trusted && "executed" in trusted ? { sent: { ok: true, mode: "sent", targetLabel: p.targetLabel, ...(trusted.executed as object) } } : trusted;
}

export async function sendImMessageTool(ctx: AiToolContext, args: Args) {
  const c = await chatAgentContext(ctx);
  const content = str(args.content, PUSH_CONTENT_MAX + 1);
  if (!content) throw new ToolDenied("请提供消息内容 content");
  if (content.length > PUSH_CONTENT_MAX) throw new ToolDenied(`消息内容不能超过 ${PUSH_CONTENT_MAX} 字`);
  const title = str(args.title, PUSH_TITLE_MAX) || null;
  const resolved = await resolveTarget(ctx, c, str(args.target, 200));
  const { agent, asker, config } = c;

  // 免确认：目标在白名单内、总开关开启，且提问人是该助手的管理员（或目标就是提问人自己的私聊）
  const authorized = canManageAgent(agent, asker) || (resolved.kind === "dm" && resolved.refId === asker.id);
  if (resolved.row && config?.enabled && authorized) {
    try {
      await requireAgentReady(ctx.client, agent);
      const target = await whitelistTarget(ctx.client, agent, config, resolved.row);
      const out = await deliverProactive(ctx.client, { agent, target, text: composePushText(content, title), source: "tool", limits: config }, ctx.now);
      await auditProactive(ctx.client, agent.id, "message_sent", `助手 ${agent.botUser.name} 经工具发送 → ${target.kind === "dm" ? "私聊" : "群聊"}`, asker.id);
      return {
        ok: true,
        mode: "sent",
        messageId: out.messageId,
        conversationId: out.conversationId,
        targetLabel: target.label,
        note: "消息已经发送，可以直接告诉用户已发送。",
      };
    } catch (e) {
      if (e instanceof PushDenied) await auditProactive(ctx.client, agent.id, deniedAction(e), `助手 ${agent.botUser.name} 经工具发送：${e.message}`, asker.id);
      denied(e);
    }
  }

  // 需要确认：提问人自己能发消息的目标（所在的群 / 能看到该助手的同事），确认后以助手身份发送
  let target;
  try {
    target = await askerTarget(ctx.client, agent, asker, resolved.kind, resolved.refId);
  } catch (e) {
    if (e instanceof PushDenied) await auditProactive(ctx.client, agent.id, deniedAction(e), `助手 ${agent.botUser.name} 经工具发送：${e.message}`, asker.id);
    return denied(e);
  }
  const payload: SendMessageDraftPayload = {
    title: title || `发给${target.label.replace(/^(私聊|群聊)：/, "")}的消息`,
    messageTitle: title,
    content,
    targetKind: target.kind,
    refId: target.refId,
    targetLabel: target.label,
    agentId: agent.id,
    agentName: agent.botUser.name,
  };
  const trusted = await sendTrusted(ctx, payload);
  if (trusted && "sent" in trusted) return trusted.sent;
  const notice = trusted?.notice ?? null;
  const draft = await createDraftCard(ctx, "send_message", { ...payload, notice });
  return {
    ok: true,
    mode: "pending_confirmation",
    draftId: draft.id,
    targetLabel: target.label,
    ...(notice ? { trustRateLimited: true } : {}),
    note: notice ? "用户对发消息开启了免确认，但 1 分钟内自动发送次数已达上限，本次已转为待确认卡片；请提示用户核对后确认，不要声称已经发送。" : "该目标不在免确认白名单内（或你未获授权），已在会话中发出「发送消息」待确认卡片。只有用户本人点击「确认发送」后才会发出；请简短告知用户核对卡片内容后确认，不要声称已经发送。",
  };
}

function inferKind(args: Args): ProactiveScheduleKind {
  const k = str(args.scheduleKind, 20).toUpperCase();
  if ((PROACTIVE_SCHEDULE_KINDS as readonly string[]).includes(k)) return k as ProactiveScheduleKind;
  if (args.delayMinutes !== undefined || args.runAt) return "ONCE";
  if (args.intervalMinutes !== undefined) return "INTERVAL";
  if (Array.isArray(args.weekdays) && args.weekdays.length) return "WEEKLY";
  if (args.timeOfDay) return "DAILY";
  return "ONCE";
}

const num = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n) : null;
};

export async function scheduleImReminderTool(ctx: AiToolContext, args: Args) {
  const c = await chatAgentContext(ctx);
  const { agent, asker, config } = c;
  const now = ctx.now ?? new Date();
  const text = str(args.text, PROACTIVE_PROMPT_MAX + 1);
  const prompt = str(args.prompt, PROACTIVE_PROMPT_MAX + 1);
  const body = text || prompt;
  if (!body) throw new ToolDenied("请提供提醒内容：固定文本用 text，需要到点再生成内容（如查询待办）用 prompt");
  const mode = text ? "TEXT" : "PROMPT";
  const name = str(args.name, PROACTIVE_NAME_MAX) || Array.from(body.replace(/\s+/g, " ")).slice(0, 20).join("");

  const resolved = await resolveTarget(ctx, c, str(args.target, 200), true);
  const isSelf = resolved.kind === "dm" && resolved.refId === asker.id;
  const targetKind: "SELF" | "DM" | "GROUP" = isSelf ? "SELF" : resolved.kind === "dm" ? "DM" : "GROUP";
  const targetRefId: string | null = isSelf ? null : resolved.refId;
  const weekdays = Array.isArray(args.weekdays) ? args.weekdays.map(num).filter((d): d is number => d !== null) : [];
  const input: ProactiveTaskInput = {
    name,
    scheduleKind: inferKind(args),
    runAt: str(args.runAt, 40) || null,
    delayMinutes: num(args.delayMinutes),
    timeOfDay: str(args.timeOfDay, 5) || null,
    weekdays,
    intervalMinutes: num(args.intervalMinutes),
    timezone: PROACTIVE_DEFAULT_TIMEZONE,
    targetKind,
    targetRefId,
    mode,
    prompt: body,
    title: str(args.title, PUSH_TITLE_MAX) || null,
    skipIfEmpty: mode === "PROMPT" && args.skipIfEmpty === true,
  };

  // 本人私聊（SELF）或白名单目标 + 总开关开启 + 助手管理员 → 直接创建并启用
  const directAllowed = isSelf || (!!resolved.row && !!config?.enabled && canManageAgent(agent, asker));
  if (directAllowed) {
    try {
      const task = await createProactiveTask(ctx.client, asker, agent.id, input, now, "聊天中");
      return {
        ok: true,
        mode: "created",
        taskId: task.id,
        name: task.name,
        taskMode: task.mode,
        schedule: task.scheduleText,
        nextRunAt: task.nextRunAt,
        nextRunText: task.nextRunAt ? `${formatZoned(task.nextRunAt, task.timezone)}（北京时间）` : null,
        target: task.targetLabel === "与我的私聊" ? "与提问人的私聊" : task.targetLabel,
        note: "定时任务已创建并启用。到点后由助手自动发送；用户可在私聊顶部的「主动推送」入口或「设置 → 我的机器人」中查看、修改、停用或删除。",
      };
    } catch (e) {
      if (e instanceof ToolDenied) throw e;
      throw new ToolDenied(e instanceof Error ? e.message : String(e));
    }
  }

  // 非白名单群聊 / 同事私聊：先校验提问人对该目标的授权，合法则生成「创建定时任务」待确认卡片
  let target;
  try {
    target = await confirmedTaskTarget(ctx.client, agent, asker, targetKind as "DM" | "GROUP", resolved.refId);
  } catch (e) {
    if (e instanceof PushDenied) await auditProactive(ctx.client, agent.id, deniedAction(e), `助手 ${agent.botUser.name} 经工具创建定时任务：${e.message}`, asker.id);
    return denied(e);
  }

  const parsed = proactiveTaskSchema.safeParse(input);
  if (!parsed.success) throw new ToolDenied(parsed.error.issues[0]?.message ?? "参数错误");
  let sched: ReturnType<typeof normalizeSchedule>;
  try {
    sched = normalizeSchedule(parsed.data, now);
    await assertTaskCaps(ctx.client, agent.id, asker.id, parsed.data.targetKind, undefined, true);
  } catch (e) {
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  }

  // 一次性任务的相对延时换算为绝对时间，确保卡片展示与确认落库一致
  const normalizedInput: ProactiveTaskInput = {
    ...input,
    scheduleKind: parsed.data.scheduleKind,
    runAt: sched.data.runAt ? sched.data.runAt.toISOString() : null,
    delayMinutes: null,
    timeOfDay: sched.data.timeOfDay,
    weekdays: parseWeekdays(sched.data.weekdays),
    intervalMinutes: sched.data.intervalMinutes,
    timezone: sched.data.timezone,
    skipIfEmpty: parsed.data.mode === "PROMPT" && parsed.data.skipIfEmpty,
  };
  const scheduleText = describeSchedule(sched.spec);
  const payload: ReminderDraftPayload = {
    title: parsed.data.name,
    agentId: agent.id,
    agentName: agent.botUser.name,
    targetLabel: target.label,
    scheduleText,
    input: normalizedInput,
  };
  const draft = await createDraftCard(ctx, "create_reminder", payload);
  return {
    ok: true,
    mode: "pending_confirmation",
    draftId: draft.id,
    name: parsed.data.name,
    targetLabel: target.label,
    schedule: scheduleText,
    nextRunAt: sched.nextRunAt?.toISOString() ?? null,
    nextRunText: sched.nextRunAt ? `${formatZoned(sched.nextRunAt, sched.data.timezone)}（北京时间）` : null,
    note: "该目标不在免确认白名单内（或尚未开启主动推送），已在会话中发出「创建定时任务」待确认卡片。只有用户本人点击「确认创建」后才会正式创建并启用；请简短告知用户核对卡片内容后确认，不要声称已经创建。",
  };
}

function summarizeTask(t: ProactiveTaskView) {
  const meta = t.lastStatus ? PROACTIVE_STATUS_META[t.lastStatus as ProactiveRunStatus] : null;
  return {
    id: t.id,
    name: t.name,
    enabled: t.enabled,
    scheduleKind: t.scheduleKind,
    schedule: t.scheduleText,
    target: t.targetLabel === "与我的私聊" ? "与提问人的私聊" : t.targetLabel,
    mode: t.mode,
    prompt: t.prompt.length > 200 ? `${t.prompt.slice(0, 199)}…` : t.prompt,
    title: t.title,
    nextRunAt: t.nextRunAt,
    nextRunText: t.nextRunAt ? `${formatZoned(t.nextRunAt, t.timezone)}（北京时间）` : null,
    lastStatus: t.lastStatus,
    lastStatusLabel: meta?.label ?? null,
    lastRunText: t.lastRunAt ? `${formatZoned(t.lastRunAt, t.timezone)}（北京时间）` : null,
    lastError: t.lastError,
    editable: t.editable,
    personal: t.personal,
    ownerConfirmed: t.ownerConfirmed,
    followUp: t.followUp,
  };
}

export async function listImRemindersTool(ctx: AiToolContext, args: Args) {
  const c = await chatAgentContext(ctx);
  const { agent, asker } = c;
  const manageable = canManageAgent(agent, asker);
  const rows = await ctx.client.aiAgentProactiveTask.findMany({
    where: visibleTasksWhere(agent.id, asker, manageable),
    orderBy: { createdAt: "asc" },
  });
  let views = await proactiveTaskViews(ctx.client, asker, agent, manageable, rows);
  if (typeof args.enabled === "boolean") views = views.filter((t) => t.enabled === args.enabled);
  const kw = str(args.keyword, 100).toLowerCase();
  if (kw) {
    views = views.filter(
      (t) =>
        t.name.toLowerCase().includes(kw) ||
        t.prompt.toLowerCase().includes(kw) ||
        t.targetLabel.toLowerCase().includes(kw),
    );
  }
  const tasks = views.map(summarizeTask);
  return { ok: true, count: tasks.length, tasks };
}

const CONTENT_UPDATE_KEYS = [
  "name",
  "scheduleKind",
  "delayMinutes",
  "runAt",
  "timeOfDay",
  "weekdays",
  "intervalMinutes",
  "text",
  "prompt",
  "title",
  "skipIfEmpty",
] as const;

function resolveUpdatedScheduleKind(existingKind: string, args: Args): ProactiveScheduleKind {
  const explicit = str(args.scheduleKind, 20).toUpperCase();
  if ((PROACTIVE_SCHEDULE_KINDS as readonly string[]).includes(explicit)) return explicit as ProactiveScheduleKind;
  if (args.delayMinutes !== undefined || args.runAt !== undefined) return "ONCE";
  if (args.intervalMinutes !== undefined) return "INTERVAL";
  if (args.weekdays !== undefined) return "WEEKLY";
  if (args.timeOfDay !== undefined) return existingKind === "WEEKLY" ? "WEEKLY" : "DAILY";
  return existingKind as ProactiveScheduleKind;
}

export async function updateImReminderTool(ctx: AiToolContext, args: Args) {
  const c = await chatAgentContext(ctx);
  const { agent, asker } = c;
  const now = ctx.now ?? new Date();
  const taskId = str(args.taskId, 64);
  if (!taskId) throw new ToolDenied("请提供要修改的任务 taskId（可先调用 list_im_reminders 获取）");
  const existing = await ctx.client.aiAgentProactiveTask.findUnique({ where: { id: taskId } });
  if (!existing || existing.agentId !== agent.id) throw new ToolDenied("任务不存在或无权访问");

  const hasContentChanges = CONTENT_UPDATE_KEYS.some((k) => args[k] !== undefined);
  try {
    let updated: ProactiveTaskView;
    if (!hasContentChanges && typeof args.enabled === "boolean") {
      updated = await setProactiveTaskEnabled(ctx.client, asker, existing.id, args.enabled, now);
    } else {
      if (!hasContentChanges && typeof args.enabled !== "boolean") throw new ToolDenied("请至少提供一个要修改的字段（如时间、内容、名称或 enabled）");
      const scheduleKind = resolveUpdatedScheduleKind(existing.scheduleKind, args);
      const nextText = args.text !== undefined ? str(args.text, PROACTIVE_PROMPT_MAX + 1) : "";
      const nextPrompt = args.prompt !== undefined ? str(args.prompt, PROACTIVE_PROMPT_MAX + 1) : "";
      const mode = nextText ? "TEXT" : nextPrompt ? "PROMPT" : (existing.mode as "PROMPT" | "TEXT");
      const prompt = nextText || nextPrompt || existing.prompt;
      const weekdays =
        args.weekdays !== undefined
          ? Array.isArray(args.weekdays)
            ? args.weekdays.map(num).filter((d): d is number => d !== null)
            : []
          : parseWeekdays(existing.weekdays);
      const delayMinutes = args.delayMinutes !== undefined ? num(args.delayMinutes) : null;
      const runAt =
        delayMinutes !== null
          ? null
          : args.runAt !== undefined
            ? str(args.runAt, 40) || null
            : existing.runAt
              ? existing.runAt.toISOString()
              : null;
      updated = await updateProactiveTask(
        ctx.client,
        asker,
        existing.id,
        {
          name: args.name !== undefined ? str(args.name, PROACTIVE_NAME_MAX) || existing.name : existing.name,
          enabled: typeof args.enabled === "boolean" ? args.enabled : existing.enabled,
          scheduleKind,
          runAt,
          delayMinutes,
          timeOfDay: args.timeOfDay !== undefined ? str(args.timeOfDay, 5) || null : existing.timeOfDay,
          weekdays,
          intervalMinutes: args.intervalMinutes !== undefined ? num(args.intervalMinutes) : existing.intervalMinutes,
          timezone: existing.timezone,
          targetKind: existing.targetKind as "SELF" | "DM" | "GROUP",
          targetRefId: existing.targetRefId,
          mode,
          prompt,
          title: args.title !== undefined ? str(args.title, PUSH_TITLE_MAX) || null : existing.title,
          skipIfEmpty: typeof args.skipIfEmpty === "boolean" ? args.skipIfEmpty : existing.skipIfEmpty,
        },
        now,
      );
    }
    return {
      ok: true,
      taskId: updated.id,
      name: updated.name,
      enabled: updated.enabled,
      taskMode: updated.mode,
      schedule: updated.scheduleText,
      nextRunAt: updated.nextRunAt,
      nextRunText: updated.nextRunAt ? `${formatZoned(updated.nextRunAt, updated.timezone)}（北京时间）` : null,
      target: updated.targetLabel === "与我的私聊" ? "与提问人的私聊" : updated.targetLabel,
      note: updated.enabled ? "定时任务已更新。" : "定时任务已暂停（停用）。",
    };
  } catch (e) {
    if (e instanceof ToolDenied) throw e;
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  }
}

export async function deleteImReminderTool(ctx: AiToolContext, args: Args) {
  const c = await chatAgentContext(ctx);
  const { agent, asker } = c;
  const taskId = str(args.taskId, 64);
  if (!taskId) throw new ToolDenied("请提供要删除的任务 taskId（可先调用 list_im_reminders 获取）");
  const existing = await ctx.client.aiAgentProactiveTask.findUnique({ where: { id: taskId } });
  if (!existing || existing.agentId !== agent.id) throw new ToolDenied("任务不存在或无权访问");
  try {
    await deleteProactiveTask(ctx.client, asker, existing.id);
    return {
      ok: true,
      deleted: true,
      taskId: existing.id,
      name: existing.name,
      note: `定时任务「${existing.name}」已删除。`,
    };
  } catch (e) {
    if (e instanceof ToolDenied) throw e;
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  }
}

export async function scheduleFollowUpReminderTool(ctx: AiToolContext, args: Args) {
  if (!ctx.proactiveRun) throw new ToolDenied("只能在定时任务执行中调用该工具");
  const text = str(args.text, PROACTIVE_PROMPT_MAX + 1);
  const prompt = str(args.prompt, PROACTIVE_PROMPT_MAX + 1);
  const body = text || prompt;
  if (!body) throw new ToolDenied("请提供跟进提醒内容：固定文本用 text，到点再生成内容用 prompt");
  const mode = text ? "TEXT" : "PROMPT";
  const name = str(args.name, PROACTIVE_NAME_MAX) || Array.from(body.replace(/\s+/g, " ")).slice(0, 20).join("");
  const task = await createFollowUpTask(
    ctx.client,
    ctx.proactiveRun,
    {
      name,
      delayMinutes: num(args.delayMinutes),
      runAt: str(args.runAt, 40) || null,
      mode,
      prompt: body,
      title: str(args.title, PUSH_TITLE_MAX) || null,
    },
    ctx.now ?? new Date(),
  );
  return {
    ok: true,
    taskId: task.id,
    name: task.name,
    followUpDepth: task.followUpDepth,
    nextRunAt: task.nextRunAt?.toISOString() ?? null,
    nextRunText: task.nextRunAt ? `${formatZoned(task.nextRunAt, task.timezone)}（北京时间）` : null,
    note: "一次性跟进提醒已创建，将在设定时间发到同一目标。",
  };
}
