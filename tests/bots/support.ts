/**
 * 三类机器人（Webhook / AI / Orca）统一体系测试的共用夹具，规格：.scratch/bot-unification/spec.md。
 * 用法：测试文件第一行 import "./setup-db"，第二行从本文件导入。机器人一律经真实的创建流程产生，Orca 部分沿用 tests/orca/v5-harness。
 */
import "./query-log";
import {
  actorOf,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  grantAs,
  mustSucceed,
  registerOwnerNode,
  type OwnerNode,
  type V5User,
} from "../orca/v5-harness";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db } from "@/lib/db";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { createWebhookBot } from "@/lib/im/webhook-admin";

// ───────────── 外部系统替身：Webhook 接收端 + OpenAI 兼容模型服务 ─────────────

export type WebhookHit = { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };

/** /hook/* 记录出站 Webhook；/v1/chat/completions 以 SSE 回一句话并记录请求；其余一律 200 */
export class Outside {
  readonly hooks: WebhookHit[] = [];
  readonly chats: unknown[] = [];
  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async start(): Promise<Outside> {
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const path = req.url ?? "";
      if (path.startsWith("/hook/")) outside.hooks.push({ path, headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> });
      if (path.endsWith("/chat/completions")) {
        outside.chats.push(JSON.parse(raw));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "模型回复" }, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const outside = new Outside(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    return outside;
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

export type Delivered = { webhook: number; ai: number; orca: string[] };
export const NOTHING: Delivered = { webhook: 0, ai: 0, orca: [] };

/** 执行 fn，返回其间三类机器人各自收到的投递；orca 给出每条指令的载荷 mode */
export async function deliveredDuring(outside: Outside, fn: () => Promise<unknown>): Promise<Delivered> {
  const hooks = outside.hooks.length;
  const chats = outside.chats.length;
  const known = (await db.orcaCommand.findMany({ select: { id: true } })).map((c) => c.id);
  await fn();
  const commands = await db.orcaCommand.findMany({ where: { id: { notIn: known } }, orderBy: { createdAt: "asc" } });
  return {
    webhook: outside.hooks.length - hooks,
    ai: outside.chats.length - chats,
    orca: commands.map((c) => String((JSON.parse(c.payloadJson) as { mode?: string }).mode)),
  };
}

// ───────────── 身份 ─────────────

export const ROLES = ["owner", "other", "superAdmin", "aiAdmin", "useGrantee", "manageGrantee", "revokedGrantee"] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_LABEL: Record<Role, string> = {
  owner: "所有者",
  other: "他人",
  superAdmin: "超管",
  aiAdmin: "AI 管理员（settings:ai）",
  useGrantee: "Orca 使用级被授权人",
  manageGrantee: "Orca 管理级被授权人",
  revokedGrantee: "Orca 已收回授权的人",
};

// ───────────── 机器人 ─────────────

export const BOT_KEYS = ["webhook", "aiPrivate", "hermesPrivate", "aiShared", "aiRoles", "orca"] as const;
export type BotKey = (typeof BOT_KEYS)[number];
export const BOT_LABEL: Record<BotKey, string> = {
  webhook: "Webhook 机器人",
  aiPrivate: "私有内置 AI",
  hermesPrivate: "私有 Hermes 助手",
  aiShared: "全员共享 AI",
  aiRoles: "指定角色共享 AI",
  orca: "Orca Bot",
};

/** userId 是影子账号；extensionId 是扩展行（WebhookConnector / AiAgent / OrcaBot）的 id */
export type FixtureBot = { key: BotKey; userId: string; extensionId: string; name: string };

/** 谁能看到 / 使用（插件开启时）；超管在三套规则里都没有旁路 */
export const VISIBLE_TO: Record<BotKey, readonly Role[]> = {
  webhook: ["owner"],
  aiPrivate: ["owner"],
  hermesPrivate: ["owner"],
  aiShared: ROLES,
  // 创建者恒可见；可见角色是使用级被授权人的角色
  aiRoles: ["aiAdmin", "useGrantee"],
  orca: ["owner", "useGrantee", "manageGrantee"],
};

export const sees = (role: Role, bot: BotKey) => VISIBLE_TO[bot].includes(role);

export type BotWorld = { cast: Record<Role, V5User>; bots: Record<BotKey, FixtureBot>; node: OwnerNode };

export async function setOrcaPlugin(enabled: boolean): Promise<void> {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled }, update: { enabled } });
}

/** 在插件关闭的状态下执行 fn，结束后恢复开启 */
export async function withOrcaDisabled<T>(fn: () => Promise<T>): Promise<T> {
  await setOrcaPlugin(false);
  try {
    return await fn();
  } finally {
    await setOrcaPlugin(true);
  }
}

export async function newWebhookBot(owner: V5User, name: string, url: string, triggerMode: "mention_only" | "all" = "mention_only"): Promise<FixtureBot> {
  const bot = await db.$transaction((tx) => createWebhookBot(tx, owner.id, { name, avatarColor: "#2383e2", outboundUrl: url, triggerMode }));
  return { key: "webhook", userId: bot.botUserId, extensionId: bot.connectorId, name };
}

type AgentSpec = { name: string; key: BotKey; visibility?: "PRIVATE" | "ALL" | "ROLES"; visibleRoleIds?: string[]; kind?: "OPENAI_COMPATIBLE" | "HERMES" };

/** 建一个模型服务（PRIVATE 用个人服务，其余用系统级服务）和绑定它的助手 */
export async function newAgentBot(creator: V5User, modelUrl: string, spec: AgentSpec): Promise<FixtureBot> {
  const actor = await actorOf(creator);
  const visibility = spec.visibility ?? "PRIVATE";
  const kind = spec.kind ?? "OPENAI_COMPATIBLE";
  const provider = await createProvider(
    db,
    actor,
    createProviderSchema.parse({
      name: `${spec.name} 的服务`,
      kind,
      baseUrl: modelUrl,
      allowPrivateNetwork: true,
      ...(visibility === "PRIVATE" ? {} : { scope: "SYSTEM" }),
      ...(kind === "HERMES" ? {} : { models: ["gpt-test"] }),
    }),
  );
  const agent = await db.$transaction((tx) =>
    createAgent(tx, actor, createAgentSchema.parse({ name: spec.name, avatarColor: "#448361", providerId: provider.id, visibility, visibleRoleIds: spec.visibleRoleIds ?? [] })),
  );
  return { key: spec.key, userId: agent.botUserId, extensionId: agent.id, name: spec.name };
}

/** 七种身份 + 六只机器人：Webhook、私有 AI 与 Orca 节点都归 owner，共享 AI 由 aiAdmin 建 */
export async function createBotWorld(outside: Outside, opts: { botGroupChats?: boolean } = {}): Promise<BotWorld> {
  await enableOrcaAndPms();
  const cast = {} as Record<Role, V5User>;
  for (const role of ROLES) cast[role] = await createUser(ROLE_LABEL[role], { superAdmin: role === "superAdmin" });
  const roleIdOf = async (user: V5User) => (await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { roleId: true } })).roleId;
  const aiAdminRole = await db.role.findUniqueOrThrow({ where: { id: await roleIdOf(cast.aiAdmin) } });
  await db.role.update({ where: { id: aiAdminRole.id }, data: { permissions: JSON.stringify([...(JSON.parse(aiAdminRole.permissions) as string[]), "settings:ai"]) } });

  const node = await registerOwnerNode(cast.owner, { botGroupChats: opts.botGroupChats });
  const orca = node.bots.mimo;
  await grantAs(cast.owner, orca.id, cast.useGrantee, "USE");
  await grantAs(cast.owner, orca.id, cast.manageGrantee, "MANAGE");
  await grantAs(cast.owner, orca.id, cast.revokedGrantee, "USE");
  mustSucceed(await deleteGrant(cast.owner, orca.id, cast.revokedGrantee.id), "收回授权");

  const bots: Record<BotKey, FixtureBot> = {
    webhook: await newWebhookBot(cast.owner, "矩阵钩子机器人", `${outside.url}/hook/owner`),
    aiPrivate: await newAgentBot(cast.owner, outside.url, { key: "aiPrivate", name: "矩阵私有助手" }),
    hermesPrivate: await newAgentBot(cast.owner, outside.url, { key: "hermesPrivate", name: "矩阵爱马仕助手", kind: "HERMES" }),
    aiShared: await newAgentBot(cast.aiAdmin, outside.url, { key: "aiShared", name: "矩阵全员助手", visibility: "ALL" }),
    aiRoles: await newAgentBot(cast.aiAdmin, outside.url, { key: "aiRoles", name: "矩阵角色助手", visibility: "ROLES", visibleRoleIds: [await roleIdOf(cast.useGrantee)] }),
    orca: { key: "orca", userId: orca.virtualUserId, extensionId: orca.id, name: orca.name },
  };
  return { cast, bots, node };
}
