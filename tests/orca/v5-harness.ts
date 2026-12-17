/**
 * OA × Orca v5 验收测试共享骨架（Forgejo mimox/OA #1 总 spec，#2–#16 各票）。只在四个已确认的边界上观察行为：
 * 1. OA 服务端入口：真实 SQLite（setup-db），以「当前用户」调用真实路由处理器、页面数据加载函数与服务层（v5-session 只替换会话）；
 * 2. 实时推送出口：REALTIME_INTERNAL_URL 指向本地捕获服务，按批记录 { userIds, event }；
 * 3. 假 Bridge：经真实 /api/orca/bridge/pair、sync、commands/claim、commands/[id]/progress|complete|fail 模拟节点，
 *    同步数据一律由 v3-fixture 录好的真实形状派生（只改 id / 名称等取值、裁掉无关条目，键与结构不变）；
 * 4. Bridge 脚本：见 v5-spec-12-bridge-groups.test.ts（真跑单文件脚本 + 假 orca 可执行文件）。
 * 用法：测试文件第一行 import "./setup-db"，第二行从本文件导入。
 */
import "./v5-session";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import type { CurrentUser } from "@/lib/auth/dal";
import type { ActionResult } from "@/lib/action";
import { issueBridgePairToken } from "@/lib/orca/bridge";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { POST as bridgePairRoute } from "@/app/api/orca/bridge/pair/route";
import { POST as bridgeSyncRoute } from "@/app/api/orca/bridge/sync/route";
import { POST as bridgeClaimRoute } from "@/app/api/orca/bridge/commands/claim/route";
import { POST as bridgeProgressRoute } from "@/app/api/orca/bridge/commands/[id]/progress/route";
import { POST as bridgeCompleteRoute } from "@/app/api/orca/bridge/commands/[id]/complete/route";
import { POST as bridgeFailRoute } from "@/app/api/orca/bridge/commands/[id]/fail/route";
import { GET as botsListRoute } from "@/app/api/orca/bots/route";
import { GET as botChatsRoute } from "@/app/api/orca/bots/[id]/chats/route";
import { GET as taskOrcaRoute } from "@/app/api/orca/tasks/[taskId]/route";
import {
  addProjectBotMemberAction,
  approvePlanAndDevelopAction,
  grantOrcaBotAction,
  listOrcaBotGrantsAction,
  removeProjectBotMemberAction,
  requestMergePrAction,
  revokeOrcaBotGrantAction,
  sendOrcaSessionMessageAction,
  startBotTopicAction,
} from "@/app/(app)/orca/actions";
import { createTask as createTaskAction, updateTask as updateTaskAction } from "@/app/(app)/pms/actions";
import { loadTaskDetail } from "@/app/(app)/pms/tasks/load-task-detail";
import { addChatMembers, createGroupChat, sendMessage } from "@/app/(app)/messages/actions";
import { GET as conversationsRoute } from "@/app/api/im/conversations/route";
import { GET as conversationRoute } from "@/app/api/im/conversations/[id]/route";
import { GET as conversationMessagesRoute } from "@/app/api/im/conversations/[id]/messages/route";
import { listNotifications } from "@/lib/inbox/service";
import type { ConversationDTO, MessageDTO } from "@/lib/im/types";
import type { BotChatsGroupDTO } from "@/lib/orca/v3/chats-view";
import { listProjectBotCandidates, listProjectBotMembers } from "@/lib/orca/project-bot-members";
import type { ClaimedCommandDTO } from "@/lib/orca/commands";
import type { TaskInput } from "@/lib/pms/service";
import type { OrcaTakeoverOutcome } from "@/lib/orca/task-takeover";
import { buildV3Payloads, REAL_BOT_IDS, REAL_BOT_KEYS, retargetV3Payloads, type RealBotKey } from "./v3-fixture";
import { mustSucceed } from "./action-result";
import { drainAfterTasks, loadCurrentUser, setSessionUser } from "./v5-session";

export { mustFail, mustSucceed, SIGNED_OUT } from "./action-result";

// ───────────── 身份工厂 ─────────────

/** 普通员工内置角色（src/lib/setup/defaults.ts「member」）+ orca:dispatch：身份之间只差所有权、授权与项目角色 */
const V5_MEMBER_PERMISSIONS = ["docs:view", "docs:edit", "docs:space_create", "oa:view", "pms:view", "orca:view", "orca:dispatch", "webhook:use", "ai:use"];

export type V5User = { id: string; name: string; email: string };

/** 隐私矩阵的八种身份（与 spec 用词一一对应） */
export const V5_ROLES = ["owner", "useGrantee", "manageGrantee", "projectManager", "member", "superAdmin", "revokedGrantee", "deactivated"] as const;
export type V5Role = (typeof V5_ROLES)[number];
export const V5_ROLE_LABEL: Record<V5Role, string> = {
  owner: "所有者",
  useGrantee: "使用级被授权人",
  manageGrantee: "管理级被授权人",
  projectManager: "项目管理者",
  member: "普通成员",
  superAdmin: "超管",
  revokedGrantee: "被收回授权的人",
  deactivated: "已停用账号",
};

const runTag = Math.random().toString(36).slice(2, 8);
let userSeq = 0;

export async function enableOrcaAndPms(): Promise<void> {
  for (const key of ["orca", "pms"]) {
    await db.appSetting.upsert({ where: { key }, create: { key, enabled: true }, update: { enabled: true } });
  }
}

/** 建一个真实账号（真实角色行，权限经 v5-session 按生产规则合并）；超管用内置超管权限 ["admin"]，其余用普通员工权限、PMS 数据范围「本人」 */
export async function createUser(label: string, opts: { superAdmin?: boolean } = {}): Promise<V5User> {
  userSeq += 1;
  const key = `v5-${runTag}-${userSeq}`;
  const role = await db.role.create({
    data: {
      key,
      name: opts.superAdmin ? `超级管理员-${userSeq}` : `普通员工-${userSeq}`,
      permissions: JSON.stringify(opts.superAdmin ? ["admin"] : V5_MEMBER_PERMISSIONS),
      permVersion: 2,
      dataScopes: JSON.stringify(opts.superAdmin ? {} : { pms: "SELF" }),
    },
  });
  const name = `${label}${runTag}`;
  const row = await db.user.create({ data: { email: `${key}@v5.example.invalid`, name, passwordHash: "x", roleId: role.id } });
  return { id: row.id, name: row.name, email: row.email };
}

/** 当前用户（与生产 getCurrentUser 同一装配）；已停用账号返回 null */
export async function sessionOf(user: V5User): Promise<CurrentUser | null> {
  return loadCurrentUser(user.id);
}

/** 必须能登录的身份：用于直接调服务层 / 数据加载函数 */
export async function actorOf(user: V5User): Promise<CurrentUser> {
  const current = await loadCurrentUser(user.id);
  assert.ok(current, `${user.name} 应为可登录账号`);
  return current;
}

/** 以 user 登录执行 Server Action：动作返回后执行其 after() 回调（与生产「响应后执行」同序），返回 ActionResult */
export async function runActionAs<T>(user: V5User | null, action: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  setSessionUser(user?.id ?? null);
  try {
    const result = await action();
    await drainAfterTasks();
    return result;
  } finally {
    setSessionUser(null);
  }
}

// ───────────── 以当前用户调用路由 ─────────────

type RouteParams = Record<string, string>;
/** 方法式声明让参数双变：任意 { params: Promise<{ id: string }> } 之类的真实路由签名都能传入 */
type RouteHandler = { bivarianceHack(req: NextRequest, ctx: { params: Promise<RouteParams> }): Promise<Response> }["bivarianceHack"];

type RouteResult<T> = { status: number; body: T; text: string };

export async function callRoute<T = Record<string, unknown>>(
  user: V5User | null,
  handler: RouteHandler,
  opts: { url: string; method?: string; params?: RouteParams; body?: unknown; headers?: Record<string, string> },
): Promise<RouteResult<T>> {
  setSessionUser(user?.id ?? null);
  try {
    const method = opts.method ?? (opts.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = { ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }), ...(opts.headers ?? {}) };
    const req = new NextRequest(new URL(opts.url, "http://127.0.0.1"), {
      method,
      headers,
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    });
    const res = await handler(req, { params: Promise.resolve(opts.params ?? {}) });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body: body as T, text };
  } finally {
    setSessionUser(null);
  }
}

// ───────────── 实时推送出口捕获 ─────────────

export type CapturedPush = { userIds: string[]; event: Record<string, unknown> };

export class RealtimeCapture {
  readonly items: CapturedPush[] = [];
  private server: Server | null = null;

  static async start(): Promise<RealtimeCapture> {
    const capture = new RealtimeCapture();
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(raw) as { batch?: CapturedPush[] };
          for (const item of parsed.batch ?? []) capture.items.push({ userIds: [...item.userIds], event: item.event });
        } catch {
          // 非法请求体忽略
        }
        res.writeHead(200).end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    capture.server = server;
    return capture;
  }

  /** 取走目前收到的全部推送 */
  drain(): CapturedPush[] {
    return this.items.splice(0, this.items.length);
  }

  /** 投递是 await 的 HTTP 请求，路由 / 动作返回时已到达；只再让出一轮事件循环 */
  async settle(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** 一批推送里所有接收人的并集 */
export function recipientsOf(items: readonly CapturedPush[]): Set<string> {
  return new Set(items.flatMap((i) => i.userIds));
}

/** 推送给某人的全部事件 JSON（用于断言零泄露） */
export function eventsFor(items: readonly CapturedPush[], userId: string): string[] {
  return items.filter((i) => i.userIds.includes(userId)).map((i) => JSON.stringify(i.event));
}

// ───────────── 假 Bridge（真实路由） ─────────────

type FakeBridgeReceipt = RouteResult<Record<string, unknown>>;

export class FakeBridge {
  /** 已领取、尚未被用例取走的指令 */
  private readonly inbox: ClaimedCommandDTO[] = [];

  constructor(
    readonly token: string,
    readonly installationId: string,
    readonly bridgeVersion: string,
  ) {}

  private auth() {
    return { Authorization: `Bearer ${this.token}` };
  }

  /** 同步一份 v3 载荷（形状来自 v3-fixture） */
  async sync(payload: unknown): Promise<FakeBridgeReceipt> {
    return callRoute(null, bridgeSyncRoute, { url: "/api/orca/bridge/sync", body: payload, headers: this.auth() });
  }

  /** 取一条满足条件的已领取指令：先看此前领到但未处理的，没有再向 OA 领取一批（领到的其余指令留待后续取用） */
  async next(match: (cmd: ClaimedCommandDTO) => boolean): Promise<ClaimedCommandDTO | undefined> {
    let hit = this.inbox.find(match);
    if (!hit) {
      this.inbox.push(...(await this.claim()));
      hit = this.inbox.find(match);
    }
    if (hit) this.inbox.splice(this.inbox.indexOf(hit), 1);
    return hit;
  }

  /** 取某任务某类型的指令（必须存在） */
  async nextTaskCommand(taskId: string, commandType: string): Promise<ClaimedCommandDTO> {
    const cmd = await this.next((c) => c.taskId === taskId && c.commandType === commandType);
    assert.ok(cmd, `Bridge 应领取到任务指令 ${commandType}`);
    return cmd;
  }

  /** 领取指令：带 protocolVersion 3 + installationId 的真实心跳形状（领取同时刷新实例心跳 = 节点在线） */
  async claim(opts: { limit?: number } = {}): Promise<ClaimedCommandDTO[]> {
    const res = await callRoute<{ ok: boolean; commands: ClaimedCommandDTO[] }>(null, bridgeClaimRoute, {
      url: "/api/orca/bridge/commands/claim",
      body: { protocolVersion: 3, installationId: this.installationId, runtimeId: `runtime-${this.installationId}`, bridgeVersion: this.bridgeVersion, limit: opts.limit ?? 20 },
      headers: this.auth(),
    });
    assert.equal(res.status, 200, `claim 应成功：${res.text}`);
    return res.body.commands;
  }

  async progress(commandId: string, body: Record<string, unknown>): Promise<FakeBridgeReceipt> {
    return callRoute(null, bridgeProgressRoute, { url: `/api/orca/bridge/commands/${commandId}/progress`, params: { id: commandId }, body, headers: this.auth() });
  }

  async complete(commandId: string, body: Record<string, unknown>): Promise<FakeBridgeReceipt> {
    return callRoute(null, bridgeCompleteRoute, { url: `/api/orca/bridge/commands/${commandId}/complete`, params: { id: commandId }, body, headers: this.auth() });
  }

  async fail(commandId: string, body: Record<string, unknown>): Promise<FakeBridgeReceipt> {
    return callRoute(null, bridgeFailRoute, { url: `/api/orca/bridge/commands/${commandId}/fail`, params: { id: commandId }, body, headers: this.auth() });
  }
}

// ───────────── 同步载荷：由 v3-fixture 派生 ─────────────

type V3FixturePayload = ReturnType<typeof buildV3Payloads>["windows"];
/** 会话条目沿用夹具的键；群成员会话归到 Bot 后 sessionKind / orcaBotId / chatKind 取值变宽 */
type V3Session = Omit<V3FixturePayload["sessions"][number], "sessionKind" | "orcaBotId" | "chatKind" | "entries"> & {
  sessionKind: string;
  orcaBotId: string | null;
  chatKind: string | null;
  /** 正文条目（v3 同步 sessions[].entries 的形状，见 v3-fixture buildRealShapeLegacyBridgePayload） */
  entries?: { seq: number; kind: "message" | "tool_group" | "tool"; role: "user" | "assistant"; content: string }[];
};
/** Bot 条目沿用夹具的键；显示名与 orcaBotId 换成测试专属取值 */
type V3Bot = Omit<V3FixturePayload["bots"][number], "name" | "orcaBotId"> & { name: string; orcaBotId: string };
export type V3Payload = Omit<V3FixturePayload, "sessions" | "bots"> & { sessions: V3Session[]; bots: V3Bot[] };

type OwnerInventoryOptions = {
  installationId: string;
  peerInstallationId: string;
  instanceName: string;
  bridgeVersion: string;
  /** 各 Bot 的显示名（全库唯一，便于断言零泄露） */
  botNames: Record<RealBotKey, string>;
  /** orcaBotId 后缀：同一测试库里多个节点同步同一夹具时保持 orcaBotId 唯一 */
  orcaBotIdSuffix: string;
  /** 把夹具里 4 条 bot-group-member- 群成员会话分别归到 4 个 Bot（Bridge 3.6.0 采集 `orca bot chats` 群成员会话的形状：bot_chat + chatKind group + groupName + 群工作区 key） */
  botGroupChats?: boolean;
};

/** Windows 节点的 inventory（v3-fixture buildV3Payloads().windows）：保留键与结构，只换取值并裁掉无关条目 */
function ownerInventoryPayload(opts: OwnerInventoryOptions): V3Payload {
  let json = JSON.stringify(retargetV3Payloads(buildV3Payloads(), opts.installationId, opts.peerInstallationId).windows);
  for (const key of REAL_BOT_KEYS) json = json.replaceAll(REAL_BOT_IDS[key], orcaBotIdOf(key, opts.orcaBotIdSuffix));
  const payload = JSON.parse(json) as V3Payload;
  const keyOf = new Map(REAL_BOT_KEYS.map((key) => [orcaBotIdOf(key, opts.orcaBotIdSuffix), key] as const));
  payload.bridgeVersion = opts.bridgeVersion;
  payload.instance.name = opts.instanceName;
  payload.bots = payload.bots.map((bot) => ({ ...bot, name: opts.botNames[keyOf.get(bot.orcaBotId)!] }));
  payload.setups = payload.setups.filter((s) => s.displayName === "OA");
  payload.workers = [];
  payload.runs = [];
  const groupBots = REAL_BOT_KEYS.map((key) => orcaBotIdOf(key, opts.orcaBotIdSuffix));
  payload.sessions = payload.sessions
    .filter((s) => /^(sess-bot-(home|topic)-|bot-group-member-)/.test(s.orcaSessionId))
    .map((s): V3Session => {
      if (!opts.botGroupChats || !s.orcaSessionId.startsWith("bot-group-member-")) return s;
      const index = Number(s.orcaSessionId.slice("bot-group-member-".length));
      return { ...s, sessionKind: "bot_chat", orcaBotId: groupBots[index % groupBots.length], chatKind: "group" };
    });
  return payload;
}

function orcaBotIdOf(key: RealBotKey, suffix: string): string {
  return `${REAL_BOT_IDS[key]}-${suffix}`;
}

export type OwnerBot = { key: RealBotKey; id: string; name: string; orcaBotId: string; virtualUserId: string };

export type OwnerNode = {
  owner: V5User;
  bridge: FakeBridge;
  installationId: string;
  nodeName: string;
  bots: Record<RealBotKey, OwnerBot>;
  payload: V3Payload;
};

let nodeSeq = 0;

/**
 * 所有者经真实流程接入一个节点：签发配对码（OA 服务层）→ 假 Bridge 用配对码换 Token（真实 pair 路由）→ 同步 inventory（真实 sync 路由）。
 * Bot 的 OA id 经所有者自己的 /api/orca/bots 取得，虚拟用户 id 经所有者的通讯录数据加载取得。
 */
export async function registerOwnerNode(
  owner: V5User,
  opts: {
    bridgeVersion?: string;
    botGroupChats?: boolean;
    botNames?: Partial<Record<RealBotKey, string>>;
    /** 同步前对载荷做取值调整（键与结构保持夹具原样） */
    transformPayload?: (payload: V3Payload) => void;
  } = {},
): Promise<OwnerNode> {
  nodeSeq += 1;
  const tag = `${runTag}${nodeSeq}`;
  const bridgeVersion = opts.bridgeVersion ?? "3.6.0";
  const nodeName = `${owner.name}的电脑${nodeSeq}`;
  const pair = await issueBridgePairToken(db, await actorOf(owner), { nodeName });
  const paired = await callRoute<{ token: string; nodeId: string }>(null, bridgePairRoute, {
    url: "/api/orca/bridge/pair",
    body: { code: pair.code, platform: "win32", bridgeVersion },
    headers: { "x-forwarded-for": `10.55.${nodeSeq % 250}.${(nodeSeq * 7) % 250}` },
  });
  assert.equal(paired.status, 200, `配对应成功：${paired.text}`);
  const installationId = `v5-install-${tag}`;
  const botNames = Object.fromEntries(REAL_BOT_KEYS.map((key) => [key, opts.botNames?.[key] ?? `${key}Bot${tag}`])) as Record<RealBotKey, string>;
  const payload = ownerInventoryPayload({
    installationId,
    peerInstallationId: `v5-peer-${tag}`,
    instanceName: nodeName,
    bridgeVersion,
    botNames,
    orcaBotIdSuffix: tag,
    botGroupChats: opts.botGroupChats,
  });
  opts.transformPayload?.(payload);
  const bridge = new FakeBridge(paired.body.token, installationId, bridgeVersion);
  const synced = await bridge.sync(payload);
  assert.equal(synced.status, 200, `inventory 同步应成功：${synced.text}`);

  const list = await callRoute<{ bots: { id: string; name: string }[] }>(owner, botsListRoute, { url: "/api/orca/bots" });
  assert.equal(list.status, 200, list.text);
  const contacts = await loadContactsOrcaBots(db, await actorOf(owner));
  const bots = {} as Record<RealBotKey, OwnerBot>;
  for (const key of REAL_BOT_KEYS) {
    const row = list.body.bots.find((b) => b.name === botNames[key]);
    assert.ok(row, `所有者的 Bot 列表应包含 ${botNames[key]}`);
    const contact = contacts.find((c) => c.botId === row.id);
    assert.ok(contact, `所有者通讯录应包含 ${botNames[key]}`);
    bots[key] = { key, id: row.id, name: botNames[key], orcaBotId: orcaBotIdOf(key, tag), virtualUserId: contact.virtualUserId };
  }
  return { owner, bridge, installationId, nodeName, bots, payload };
}

/** 让节点离线（种子：把实例与节点的最近心跳拨到 10 分钟前；不改全局时钟） */
export async function markNodeOffline(node: OwnerNode): Promise<void> {
  const past = new Date(Date.now() - 10 * 60_000);
  const instance = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: node.installationId }, select: { id: true, nodeId: true } });
  await db.orcaInstance.update({ where: { id: instance.id }, data: { lastHeartbeatAt: past } });
  if (instance.nodeId) await db.orcaBridgeNode.update({ where: { id: instance.nodeId }, data: { lastHeartbeatAt: past, lastSyncedAt: past } });
}

// ───────────── 授权（Bot 详情「授权」面板的真实 Server Action） ─────────────

type GrantLevel = "USE" | "MANAGE";

export async function postGrant(actor: V5User, botId: string, granteeUserId: string, level?: GrantLevel) {
  return runActionAs(actor, () => grantOrcaBotAction(botId, granteeUserId, level));
}

export async function deleteGrant(actor: V5User, botId: string, granteeUserId: string) {
  return runActionAs(actor, () => revokeOrcaBotGrantAction(botId, granteeUserId));
}

export async function listGrants(actor: V5User, botId: string) {
  return runActionAs(actor, () => listOrcaBotGrantsAction(botId));
}

/** 所有者授权（setup 用，必须成功） */
export async function grantAs(owner: V5User, botId: string, grantee: V5User, level?: GrantLevel): Promise<void> {
  const res = await postGrant(owner, botId, grantee.id, level);
  mustSucceed(res, "所有者授权");
}

// ───────────── 项目与任务 ─────────────

export type SeededProject = { id: string; code: string; name: string };
let projectSeq = 0;

/** 种子：建一个 OA 项目（manager = 项目负责人 / 项目管理者；其余成员按 role 写入 ProjectMember） */
export async function seedProject(manager: V5User, members: { user: V5User; role: "owner" | "member" }[]): Promise<SeededProject> {
  projectSeq += 1;
  const code = `V5${runTag}${projectSeq}`.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);
  const name = `v5 验收项目 ${projectSeq}`;
  const project = await db.project.create({
    data: {
      code,
      name,
      ownerId: manager.id,
      status: "ACTIVE",
      members: { create: [{ userId: manager.id, role: "owner" }, ...members.filter((m) => m.user.id !== manager.id).map((m) => ({ userId: m.user.id, role: m.role }))] },
    },
  });
  return { id: project.id, code, name };
}

/** 种子：把项目绑定到所有者节点同步来的 OA 仓库检出（WORKER_DIRECT，固定检出） */
export async function seedProjectBinding(project: SeededProject, node: OwnerNode): Promise<void> {
  const setup = await db.orcaHostSetup.findFirstOrThrow({
    where: { instance: { installationId: node.installationId }, displayName: "OA", removedAt: null },
    select: { id: true, projectId: true, legacyRepoId: true },
  });
  assert.ok(setup.legacyRepoId && setup.projectId, "OA 检出应已同步出仓库与逻辑项目");
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: setup.legacyRepoId,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: setup.projectId,
      defaultHostSetupId: setup.id,
      hostPolicy: "PINNED",
      defaultWorkMode: "WORKER_DIRECT",
      createdById: node.owner.id,
    },
  });
}

/** 经项目成员面板的真实 Server Action 把 Bot 拉进项目（拉的人 = 引入人） */
export async function addBotMember(actor: V5User, projectId: string, botId: string) {
  return runActionAs(actor, () => addProjectBotMemberAction(projectId, botId));
}

/** 经项目成员面板的真实 Server Action 把 Bot 移出项目 */
export async function removeBotMember(actor: V5User, projectId: string, botId: string) {
  return runActionAs(actor, () => removeProjectBotMemberAction(projectId, botId));
}

/** 项目成员页加载的 Bot 成员与可添加候选（服务层）；viewer 必须能登录 */
export async function listBotMembers(viewer: V5User, projectId: string) {
  const actor = await actorOf(viewer);
  const [members, candidates] = await Promise.all([listProjectBotMembers(db, actor, projectId), listProjectBotCandidates(db, actor, projectId)]);
  return { members, candidates };
}

/** PMS 新建任务的真实 Server Action（含 Bot 接手）；返回 ActionResult */
export async function createTaskAs(actor: V5User, projectId: string | null, input: TaskInput) {
  return runActionAs(actor, () => createTaskAction(projectId, input));
}

/** PMS 更新任务的真实 Server Action（含 Bot 接手）；返回 ActionResult */
export async function updateTaskAs(actor: V5User, taskId: string, input: TaskInput) {
  return runActionAs(actor, () => updateTaskAction(taskId, input));
}

/** setup 用：新建任务必须成功 */
export async function mustCreateTask(actor: V5User, projectId: string, input: TaskInput): Promise<{ id: string; takeover: OrcaTakeoverOutcome[] }> {
  const res = await createTaskAs(actor, projectId, input);
  assert.ok(res.ok, `新建任务应成功：${res.ok ? "" : res.error}`);
  return { id: res.data.id, takeover: res.data.takeover };
}

// ───────────── 任务接手流程（假 Bridge 回执，形状取自现有 complete 路由契约） ─────────────

export const PLAN_RECEIPT = {
  refinedSpecMarkdown: "### 完善需求\n- 合成需求：按任务描述交付",
  planMarkdown: "### 实施方案\n- 步骤一：实现\n- 步骤二：自测",
  questions: [],
};

export const DEVELOP_RECEIPT = {
  workBranch: "orca/v5-acceptance",
  commits: [{ sha: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0", shortSha: "a1b2c3d", message: "feat: 合成交付" }],
  prNumber: 12,
  prUrl: "https://github.com/mimoxh/OA/pull/12",
  prState: "OPEN",
  testSummary: "合成测试全部通过",
  qaVerdict: "PASS",
  qaSummary: "合成复核通过",
};

const MERGE_RECEIPT = { mergeCommitSha: "f1e2d3c4b5a6f7e8d9c0b1a2f3e4d5c6b7a8f9e0", worktreeCleaned: true, dualRemotesSynced: false, summary: "合成合并完成" };

/** Bridge 交回规划（task.plan_requested 完成回执） */
export async function deliverPlan(node: OwnerNode, taskId: string): Promise<void> {
  const cmd = await node.bridge.nextTaskCommand(taskId, "task.plan_requested");
  const res = await node.bridge.complete(cmd.id, PLAN_RECEIPT);
  assert.equal(res.status, 200, res.text);
}

/** 拍板确认方案（任务 Orca 面板的真实 Server Action），返回开发指令 id */
export async function approvePlan(approver: V5User, taskId: string): Promise<string> {
  return mustSucceed(await runActionAs(approver, () => approvePlanAndDevelopAction(taskId, { answers: [] })), "确认方案").commandId;
}

/** Bridge 领取开发指令、回报开发中、交回 PR（task.develop_approved 进度 + 完成回执） */
export async function deliverDevelop(node: OwnerNode, taskId: string): Promise<void> {
  const cmd = await node.bridge.nextTaskCommand(taskId, "task.develop_approved");
  const progress = await node.bridge.progress(cmd.id, { phaseStatus: "DEVELOPING", statusText: "Worker 开发中" });
  assert.equal(progress.status, 200, progress.text);
  const done = await node.bridge.complete(cmd.id, DEVELOP_RECEIPT);
  assert.equal(done.status, 200, done.text);
}

/** 委托合并 PR（任务 Orca 面板的真实 Server Action） */
export async function requestMerge(approver: V5User, taskId: string): Promise<void> {
  mustSucceed(await runActionAs(approver, () => requestMergePrAction(taskId)), "委托合并");
}

/** Bridge 交回合并结果（task.merge_requested 完成回执） */
export async function deliverMerge(node: OwnerNode, taskId: string): Promise<void> {
  const cmd = await node.bridge.nextTaskCommand(taskId, "task.merge_requested");
  const res = await node.bridge.complete(cmd.id, MERGE_RECEIPT);
  assert.equal(res.status, 200, res.text);
}

/** 任务的 Orca 运行状态（任务 Orca 面板的真实路由） */
export async function taskRunOf(viewer: V5User, taskId: string) {
  return callRoute<{ run: { status: string; takeoverRole?: string | null } | null }>(viewer, taskOrcaRoute, { url: `/api/orca/tasks/${taskId}`, params: { taskId } });
}

/** 任务详情（页面数据加载函数）；看不到或账号无法登录时返回 null */
export async function taskDetailOf(viewer: V5User, taskId: string) {
  const session = await loadCurrentUser(viewer.id);
  return session ? loadTaskDetail(session, taskId) : null;
}

// ───────────── Bot 单聊（话题） ─────────────

export async function botChats(viewer: V5User, botId: string) {
  return callRoute<BotChatsGroupDTO & { code?: string }>(viewer, botChatsRoute, { url: `/api/orca/bots/${botId}/chats`, params: { id: botId } });
}

/** 在 Bot 会话里发消息（会话输入框的真实 Server Action） */
export async function sendSessionMessage(actor: V5User, sessionId: string, message: string) {
  return runActionAs(actor, () => sendOrcaSessionMessageAction(sessionId, message));
}

/** 给 Bot 开新话题（新话题弹窗的真实 Server Action） */
export async function startTopic(actor: V5User, botId: string, input: { subject: string; body: string }) {
  return runActionAs(actor, () => startBotTopicAction(botId, input));
}

/** 所有者视角的 Bot 主会话（Home）OA 会话 id */
export async function homeSessionId(owner: V5User, botId: string): Promise<string> {
  const res = await botChats(owner, botId);
  assert.equal(res.status, 200, res.text);
  const home = res.body.home[0];
  assert.ok(home, "Bot 应有主会话");
  return home.sessionId;
}

// ───────────── IM（真实路由与 Server Action） ─────────────

let clientMsgSeq = 0;

/** Tiptap 文档：可带 @提及（与输入框产出的结构一致） */
export function messageDoc(text: string, mentions: { id: string; label: string }[] = []) {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [...mentions.flatMap((m) => [{ type: "mention", attrs: { id: m.id, label: m.label } }, { type: "text", text: " " }]), { type: "text", text }] }],
  };
}

export async function sendImMessage(sender: V5User, conversationId: string, content: unknown) {
  clientMsgSeq += 1;
  return runActionAs(sender, () => sendMessage({ conversationId, clientMsgId: `v5-${runTag}-${clientMsgSeq}`, content }));
}

export async function createGroupAs(owner: V5User, name: string, members: V5User[]) {
  return runActionAs(owner, () => createGroupChat({ name, memberIds: members.map((m) => m.id) }));
}

export async function addGroupMembersAs(actor: V5User, conversationId: string, memberIds: string[]) {
  return runActionAs(actor, () => addChatMembers({ conversationId, memberIds }));
}

export async function conversationsOf(viewer: V5User) {
  return callRoute<{ conversations: ConversationDTO[] }>(viewer, conversationsRoute, { url: "/api/im/conversations" });
}

export async function conversationOf(viewer: V5User, conversationId: string) {
  return callRoute<{ conversation: ConversationDTO; members: { id: string; name: string }[] | null }>(viewer, conversationRoute, {
    url: `/api/im/conversations/${conversationId}`,
    params: { id: conversationId },
  });
}

export async function messagesOf(viewer: V5User, conversationId: string) {
  return callRoute<{ messages: MessageDTO[] }>(viewer, conversationMessagesRoute, {
    url: `/api/im/conversations/${conversationId}/messages?limit=100`,
    params: { id: conversationId },
  });
}

/** 通知列表入口（收件箱同一服务） */
export async function notificationsOf(user: V5User) {
  return listNotifications(db, user.id, {});
}

// ───────────── 断言工具 ─────────────

/** 返回体（任意 JSON）里不出现任何给定标记（Bot id / 名称 / 虚拟用户 id） */
export function assertNoLeak(value: unknown, markers: readonly string[], message: string): void {
  const json = typeof value === "string" ? value : JSON.stringify(value ?? null);
  for (const marker of markers) assert.ok(!json.includes(marker), `${message}：不应出现「${marker}」`);
}

export function botMarkers(bot: OwnerBot): string[] {
  return [bot.id, bot.name, bot.virtualUserId, bot.orcaBotId];
}

