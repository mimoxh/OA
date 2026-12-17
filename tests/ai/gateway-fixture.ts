/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
// Unified Action Gateway 测试共用：建角色 / 成员 / 内置助手，以提问人身份调用动作。测试文件须先 import "./setup-db"。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db } from "@/lib/db";
import { getOrCreateDirect } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { executeToolCall, loadToolContext, type AiToolContext } from "@/lib/ai/tools";
import { AI_CAPABILITY_NAMES } from "@/lib/ai/shared";
import type { Card } from "@/lib/im/types";

export type UserSpec = { key: string; perms: string[]; scopes?: Record<string, string>; dept?: string };

export type Fixture = {
  ids: Record<string, string>;
  bot: string;
  agentId: string;
  ctx: (userKey: string, opts?: { chat?: boolean; source?: "im" | "mcp" }) => Promise<AiToolContext>;
  call: (ctx: AiToolContext, name: string, args?: Record<string, unknown>, enabled?: readonly string[]) => Promise<{ ok: boolean; result: any }>;
  card: (draftId: string) => Promise<Card>;
  close: () => Promise<void>;
};

export async function setupGateway(users: UserSpec[], depts: { key: string; name: string; parent?: string }[] = []): Promise<Fixture> {
  const rt: Server = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
  // 协同服务默认不可用（指向一个立即拒绝连接的端口）；需要真实协同服务的测试自行覆盖
  process.env.COLLAB_HTTP_URL ??= "http://127.0.0.1:9";

  // ERP / 财务 / WMS / TMS 默认停用：网关测试覆盖转销售单与回款，显式启用它们
  for (const key of ["erp", "finance", "wms", "tms"]) await db.appSetting.upsert({ where: { key }, update: { enabled: true }, create: { key, enabled: true } });
  const ids: Record<string, string> = {};
  for (const d of depts) ids[`dept:${d.key}`] = (await db.department.create({ data: { name: d.name, parentId: d.parent ? ids[`dept:${d.parent}`] : null } })).id;
  const adminRole = await db.role.create({ data: { key: "admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  ids.admin = (await db.user.create({ data: { email: "admin@gw.test", name: "管理员", passwordHash: "x", roleId: adminRole.id } })).id;
  for (const u of users) {
    const role = await db.role.create({ data: { key: `r-${u.key}`, name: `r-${u.key}`, permissions: JSON.stringify(u.perms), permVersion: 2, dataScopes: JSON.stringify(u.scopes ?? {}) } });
    ids[u.key] = (await db.user.create({ data: { email: `${u.key}@gw.test`, name: u.key, passwordHash: "x", roleId: role.id, departmentId: u.dept ? ids[`dept:${u.dept}`] : null } })).id;
  }
  const admin = (await loadAiViewer(db, ids.admin))!;
  const p = await createProvider(
    db,
    admin,
    createProviderSchema.parse({ name: "mock", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: "http://127.0.0.1:9/v1", models: ["gpt-test"], allowPrivateNetwork: true }),
  );
  const agent = await db.$transaction((tx) =>
    createAgent(tx, admin, createAgentSchema.parse({ name: "OA 助手", avatarColor: "#337ea9", providerId: p.id, visibility: "ALL", enabledTools: AI_CAPABILITY_NAMES })),
  );

  const ctx: Fixture["ctx"] = async (userKey, opts = {}) => {
    const c = (await loadToolContext(db, ids[userKey]))!;
    if (opts.chat !== false) {
      const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], agent.botUserId));
      c.chat = { conversationId: conv.id, botUserId: agent.botUserId, replyToId: null, threadRootId: null };
    }
    c.source = opts.source ?? "im";
    c.agentId = agent.id;
    return c;
  };
  const call: Fixture["call"] = async (c, name, args = {}, enabled = AI_CAPABILITY_NAMES) => {
    const r = await executeToolCall({ id: "call_t", type: "function", function: { name, arguments: JSON.stringify(args) } }, enabled, c, 30_000);
    return { ok: r.ok, result: r.result as any };
  };
  const card: Fixture["card"] = async (draftId) => {
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: draftId } });
    const m = await db.message.findUniqueOrThrow({ where: { id: d.messageId! } });
    return JSON.parse(m.content) as Card;
  };
  return {
    ids,
    bot: agent.botUserId,
    agentId: agent.id,
    ctx,
    call,
    card,
    close: async () => {
      await db.$disconnect();
      await new Promise<void>((r) => rt.close(() => r()));
    },
  };
}

export const md = (text: string) => JSON.stringify({ type: "doc", content: text.split("\n").map((t) => ({ type: "paragraph", content: t ? [{ type: "text", text: t }] : undefined })) });
