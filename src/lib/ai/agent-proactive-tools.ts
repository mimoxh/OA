/**
 * 内置 AI 的主动发消息工具（聊天中由模型调用，以提问人的身份校验）：
 * - send_im_message：白名单目标 + 已开启 + 提问人已获授权 → 直接发送；否则提问人自己能发的目标 → 生成「发送消息」待确认卡片；其余拒绝；
 * - schedule_im_reminder：给提问人自己建个人提醒（默认），或由助手管理员建发到白名单目标的共享任务。
 * Hermes 助手不提供这两个工具的实现（Hermes 走 MCP 主动推送）。
 */
import type { AiAgentProactiveTarget } from "@/generated/prisma/client";
import { canManageAgent } from "./admin";
import { createDraftCard } from "./drafts";
import { loadAiViewer, type AiViewer } from "./visibility";
import { ToolDenied, type AiToolContext } from "./tools/context";
import {
  agentUsable,
  askerTarget,
  auditProactive,
  createProactiveTask,
  deliverProactive,
  describeTargets,
  isBuiltinAgent,
  loadConfig,
  loadProactiveAgentByBot,
  ProactiveDenied,
  requireAgentReady,
  whitelistTarget,
  type ProactiveAgent,
  type SendMessageDraftPayload,
} from "./agent-proactive";
import {
  composeProactiveText,
  formatZoned,
  PROACTIVE_CONTENT_MAX,
  PROACTIVE_DEFAULT_TIMEZONE,
  PROACTIVE_NAME_MAX,
  PROACTIVE_PROMPT_MAX,
  PROACTIVE_SCHEDULE_KINDS,
  PROACTIVE_TITLE_MAX,
  type ProactiveScheduleKind,
  type ProactiveTargetKind,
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
  return { agent, asker, config: await loadConfig(ctx.client, agent.id) };
}

type Resolved = { kind: ProactiveTargetKind; refId: string; label: string; row: AiAgentProactiveTarget | null };

const stripPrefix = (s: string) =>
  s
    .replace(/^(私聊|群聊|群)[:：]\s*/, "")
    .replace(/^与\s*(.+?)\s*的私聊$/, "$1")
    .trim();

/** 解析模型给的 target：白名单 targetId / 名称、「我」、「本群」、群 id / 名称（提问人所在的群）、同事 id / 姓名 */
async function resolveTarget(ctx: AiToolContext, c: ChatAgentCtx, raw: string, emptyMeansSelf = false): Promise<Resolved> {
  const { client } = ctx;
  const rows = c.config?.targets ?? [];
  const attach = (kind: ProactiveTargetKind, refId: string) => rows.find((r) => r.kind === (kind === "dm" ? "DM" : "GROUP") && r.refId === refId) ?? null;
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
  if (e instanceof ProactiveDenied) throw new ToolDenied(e.message);
  throw e;
};

export async function sendImMessageTool(ctx: AiToolContext, args: Args) {
  const c = await chatAgentContext(ctx);
  const content = str(args.content, PROACTIVE_CONTENT_MAX + 1);
  if (!content) throw new ToolDenied("请提供消息内容 content");
  if (content.length > PROACTIVE_CONTENT_MAX) throw new ToolDenied(`消息内容不能超过 ${PROACTIVE_CONTENT_MAX} 字`);
  const title = str(args.title, PROACTIVE_TITLE_MAX) || null;
  const resolved = await resolveTarget(ctx, c, str(args.target, 200));
  const { agent, asker, config } = c;

  // 免确认：目标在白名单内、总开关开启，且提问人是该助手的管理员（或目标就是提问人自己的私聊）
  const authorized = canManageAgent(agent, asker) || (resolved.kind === "dm" && resolved.refId === asker.id);
  if (resolved.row && config?.enabled && authorized) {
    try {
      await requireAgentReady(ctx.client, agent);
      const target = await whitelistTarget(ctx.client, agent, config, resolved.row);
      const out = await deliverProactive(ctx.client, { agent, target, text: composeProactiveText(content, title), source: "tool", limits: config }, ctx.now);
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
      if (e instanceof ProactiveDenied) await auditProactive(ctx.client, agent.id, e.action, `助手 ${agent.botUser.name} 经工具发送：${e.message}`, asker.id);
      denied(e);
    }
  }

  // 需要确认：提问人自己能发消息的目标（所在的群 / 能看到该助手的同事），确认后以助手身份发送
  let target;
  try {
    target = await askerTarget(ctx.client, agent, asker, resolved.kind, resolved.refId);
  } catch (e) {
    if (e instanceof ProactiveDenied) await auditProactive(ctx.client, agent.id, e.action, `助手 ${agent.botUser.name} 经工具发送：${e.message}`, asker.id);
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
  const draft = await createDraftCard(ctx, "send_message", payload);
  return {
    ok: true,
    mode: "pending_confirmation",
    draftId: draft.id,
    targetLabel: target.label,
    note: "该目标不在免确认白名单内（或你未获授权），已在会话中发出「发送消息」待确认卡片。只有用户本人点击「确认发送」后才会发出；请简短告知用户核对卡片内容后确认，不要声称已经发送。",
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
  const text = str(args.text, PROACTIVE_PROMPT_MAX + 1);
  const prompt = str(args.prompt, PROACTIVE_PROMPT_MAX + 1);
  const body = text || prompt;
  if (!body) throw new ToolDenied("请提供提醒内容：固定文本用 text，需要到点再生成内容（如查询待办）用 prompt");
  const mode = text ? "TEXT" : "PROMPT";
  const name = str(args.name, PROACTIVE_NAME_MAX) || Array.from(body.replace(/\s+/g, " ")).slice(0, 20).join("");

  const resolved = await resolveTarget(ctx, c, str(args.target, 200), true);
  let targetKind: "SELF" | "DM" | "GROUP" = "SELF";
  let targetRefId: string | null = null;
  if (!(resolved.kind === "dm" && resolved.refId === asker.id)) {
    if (!resolved.row || !config?.enabled || !canManageAgent(agent, asker)) {
      throw new ToolDenied("只能给提问人自己设置提醒（发到与助手的私聊）。发到群聊或他人需要助手管理员先把目标加入该助手的主动推送白名单，并由管理员本人设置。");
    }
    targetKind = resolved.kind === "dm" ? "DM" : "GROUP";
    targetRefId = resolved.refId;
  }
  const weekdays = Array.isArray(args.weekdays) ? args.weekdays.map(num).filter((d): d is number => d !== null) : [];
  try {
    const task = await createProactiveTask(
      ctx.client,
      asker,
      agent.id,
      {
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
        title: str(args.title, PROACTIVE_TITLE_MAX) || null,
        skipIfEmpty: args.skipIfEmpty === true,
      },
      ctx.now ?? new Date(),
      "聊天中",
    );
    return {
      ok: true,
      taskId: task.id,
      name: task.name,
      schedule: task.scheduleText,
      nextRunAt: task.nextRunAt,
      nextRunText: task.nextRunAt ? `${formatZoned(task.nextRunAt)}（北京时间）` : null,
      target: task.targetLabel === "与我的私聊" ? "与提问人的私聊" : task.targetLabel,
      note: "提醒已创建。到点后由助手发送；用户可在私聊顶部的「主动推送」入口或「设置 → AI 助手」中查看、停用或删除。",
    };
  } catch (e) {
    if (e instanceof ToolDenied) throw e;
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  }
}
