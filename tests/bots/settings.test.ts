// 「设置 → 我的机器人」验收测试（规格 P3）：身份 × 机器人 × 插件开关的可见性、分区与详情页签；真实页面组件的权限跳转、新建入口与 Orca 目录按钮；
// 旧地址 308 重定向；导航与「我的」页入口。可见范围仍以 support.ts 的 VISIBLE_TO 为准，不另立规则。
import "./setup-db";
import { BOT_KEYS, BOT_LABEL, createBotWorld, Outside, ROLE_LABEL, ROLES, sees, withOrcaDisabled, type BotKey, type BotWorld, type Role } from "./support";
import { orcaTablesTouchedBy } from "./query-log";
import { actorOf, assertNoLeak, createUser, type V5User } from "../orca/v5-harness";
import { setSessionUser } from "../orca/v5-session";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import BotSettingsPage from "@/app/(app)/settings/bots/page";
import AiSettingsPage from "@/app/(app)/settings/ai/page";
import WebhooksPage from "@/app/(app)/settings/webhooks/page";
import { BotList } from "@/components/settings/bots/bot-list";
import { NewBotButton } from "@/components/settings/bots/new-bot-button";
import { OrcaCatalogButton } from "@/components/settings/orca-catalog-panel";
import { OrcaNodeAccessDialog } from "@/components/settings/orca-node-access-dialog";
import { canOpenBotSettings, loadBotSettings } from "@/lib/bots/settings";
import { botDetailTabs, type BotDetailTab, type BotSection } from "@/lib/bots/settings-shared";
import { db } from "@/lib/db";

let outside: Outside;
let world: BotWorld;
/** 只有旧版基础权限、没有任何机器人权限点的成员；orcaOnly 另被授权使用 Orca Bot */
let nobody: V5User;
let orcaOnly: V5User;

async function setPermissions(user: V5User, permissions: string[]): Promise<void> {
  const { roleId } = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { roleId: true } });
  await db.role.update({ where: { id: roleId }, data: { permissions: JSON.stringify(permissions), permVersion: 2 } });
}

before(async () => {
  outside = await Outside.start();
  process.env.REALTIME_INTERNAL_URL = outside.url;
  world = await createBotWorld(outside);
  nobody = await createUser("无机器人权限");
  orcaOnly = await createUser("只有 Orca 授权");
  for (const u of [nobody, orcaOnly]) await setPermissions(u, ["docs:view"]);
  await db.orcaBotGrant.create({ data: { botId: world.bots.orca.extensionId, granteeUserId: orcaOnly.id, grantedById: world.cast.owner.id, level: "USE" } });
});

after(async () => {
  await db.$disconnect();
  await outside.close();
});

const markersOf = (bot: BotKey) => [world.bots[bot].userId, world.bots[bot].extensionId, world.bots[bot].name];
const manager = (role: Role) => role === "aiAdmin" || role === "superAdmin";

/** 某身份应在列表里看到的机器人、分区与详情页签；null = 不出现 */
function expected(role: Role, key: BotKey, orcaOn: boolean): { section: BotSection; tabs: BotDetailTab[] } | null {
  const full: Record<"webhook" | "ai", BotDetailTab[]> = { webhook: ["info", "connection", "run", "logs"], ai: ["info", "connection", "run", "proactive"] };
  if (key === "webhook") return role === "owner" ? { section: "mine", tabs: full.webhook } : null;
  if (key === "aiPrivate" || key === "hermesPrivate") return role === "owner" ? { section: "mine", tabs: full.ai } : null;
  if (key === "orca") {
    if (!orcaOn || !sees(role, "orca")) return null;
    if (role === "owner") return { section: "mine", tabs: ["info", "run", "grant"] };
    return role === "manageGrantee" ? { section: "mine", tabs: ["info", "run"] } : { section: "available", tabs: ["info"] };
  }
  // 共享助手：settings:ai 管理；其余人只有对自己开放的才出现
  if (manager(role)) return { section: "shared", tabs: full.ai };
  return sees(role, key) ? { section: "available", tabs: full.ai } : null;
}

async function assertSettings(role: Role, orcaOn: boolean): Promise<void> {
  const viewer = await actorOf(world.cast[role]);
  const data = await loadBotSettings(db, viewer);
  for (const key of BOT_KEYS) {
    const label = `${ROLE_LABEL[role]} × ${BOT_LABEL[key]}`;
    const want = expected(role, key, orcaOn);
    const rows = data.entries.filter((e) => e.botUserId === world.bots[key].userId);
    assert.equal(rows.length, want ? 1 : 0, label);
    if (!want) {
      assertNoLeak(data, markersOf(key), label);
      continue;
    }
    assert.equal(rows[0].section, want.section, `${label}：分区`);
    assert.equal(rows[0].manageable, want.section !== "available", `${label}：能否管理`);
    assert.deepEqual(botDetailTabs(rows[0]), want.tabs, `${label}：详情页签`);
  }
  if (!manager(role)) assert.equal(data.agentForm!.providerOptions.some((p) => /全员|角色/.test(p.name)), false, "系统级服务不给普通成员选");
}

describe("P3 列表：每个身份 × 每类机器人的分区、能否管理与详情页签", () => {
  for (const role of ROLES) {
    it(ROLE_LABEL[role], () => assertSettings(role, true));
    it(`${ROLE_LABEL[role]}（Orca 插件关闭：没有 Orca 区块，Orca 表零查询）`, () =>
      withOrcaDisabled(async () => {
        await assertSettings(role, false);
        const viewer = await actorOf(world.cast[role]);
        assert.deepEqual(await orcaTablesTouchedBy(() => loadBotSettings(db, viewer)), []);
        assert.equal((await loadBotSettings(db, viewer)).kinds.includes("orca"), false);
      }));
  }

  it("Webhook 的出站地址（明文与密文）与回调 Token 不随列表下发", async () => {
    const connector = await db.webhookConnector.findUniqueOrThrow({ where: { id: world.bots.webhook.extensionId } });
    const data = JSON.stringify(await loadBotSettings(db, await actorOf(world.cast.owner)));
    for (const secret of [connector.outboundUrl, `${outside.url}/hook/owner`, connector.inboundTokenHash]) assert.equal(data.includes(secret), false);
  });

  it("对我开放的 Hermes 助手没有「主动消息」：推送按 profile 配置，只有管理者能改", async () => {
    const data = await loadBotSettings(db, await actorOf(world.cast.owner));
    const hermes = data.entries.find((e) => e.botUserId === world.bots.hermesPrivate.userId)!;
    assert.deepEqual(botDetailTabs({ ...hermes, manageable: false, section: "available" }), ["info", "connection", "run"]);
  });
});

// ───────────── 页面：直接执行真实页面组件 ─────────────

type Query = Record<string, string>;
type PageFn = (props: { params: Promise<Record<string, never>>; searchParams: Promise<Query> }) => ReactNode | Promise<ReactNode>;
type Outcome = { redirect: string; status: number } | { tree: ReactElement<Record<string, unknown>>[] };

/** 执行页面：发生跳转时给出目标与状态码，否则展平元素树（含 actions 等属性里的元素） */
async function open(page: PageFn, user: V5User | null, query: Query = {}): Promise<Outcome> {
  setSessionUser(user?.id ?? null);
  try {
    const tree: ReactElement<Record<string, unknown>>[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!isValidElement(node)) return;
      const el = node as ReactElement<Record<string, unknown>>;
      tree.push(el);
      Object.values(el.props).forEach(walk);
    };
    walk(await page({ params: Promise.resolve({}), searchParams: Promise.resolve(query) }));
    return { tree };
  } catch (e) {
    const [tag, , url, status] = String((e as { digest?: unknown }).digest ?? "").split(";");
    if (tag !== "NEXT_REDIRECT") throw e;
    return { redirect: url, status: Number(status) };
  } finally {
    setSessionUser(null);
  }
}

const bots = BotSettingsPage as PageFn;
const FORBIDDEN = (p?: string) => ({ redirect: p ? `/forbidden?p=${encodeURIComponent(p)}` : "/forbidden", status: 307 });

async function rendered(user: V5User, query: Query = {}) {
  const res = await open(bots, user, query);
  assert.ok("tree" in res, `不应跳转：${JSON.stringify(res)}`);
  const props = <P,>(type: unknown) => res.tree.find((el) => el.type === type)?.props as P | undefined;
  return {
    tree: res.tree,
    list: props<ComponentProps<typeof BotList>>(BotList)!,
    create: props<ComponentProps<typeof NewBotButton>>(NewBotButton),
    catalog: props<ComponentProps<typeof OrcaCatalogButton>>(OrcaCatalogButton),
    node: props<ComponentProps<typeof OrcaNodeAccessDialog>>(OrcaNodeAccessDialog),
    filters: (props<{ items: { href: string }[] }>(res.tree.find((el) => Array.isArray(el.props.items))?.type)?.items ?? []).map((i) => i.href),
  };
}

describe("P3 页面：权限、筛选与新建入口", () => {
  it("什么都不能管的成员进不来；缺哪类权限就提示哪个权限点", async () => {
    assert.deepEqual(await open(bots, nobody), FORBIDDEN());
    assert.deepEqual(await open(bots, nobody, { kind: "webhook" }), FORBIDDEN("webhook:use"));
    assert.deepEqual(await open(bots, nobody, { kind: "ai" }), FORBIDDEN("ai:use"));
    await setPermissions(nobody, ["docs:view", "webhook:use"]);
    try {
      const page = await rendered(nobody);
      assert.deepEqual([page.create?.kinds, page.create?.agentForm], [["webhook"], null], "只有 webhook:use 时没有 AI 表单数据");
      assert.deepEqual(await open(bots, nobody, { kind: "ai" }), FORBIDDEN("ai:use"));
    } finally {
      await setPermissions(nobody, ["docs:view"]);
    }
  });

  it("没有 webhook:use 与 ai:use、但被授权使用 Orca Bot 的成员：只看到这只 Bot，没有新建入口；插件关闭后进不来", async () => {
    const page = await rendered(orcaOnly);
    assert.deepEqual(page.list.entries.map((e) => e.botUserId), [world.bots.orca.userId]);
    assert.deepEqual([page.create, page.catalog, page.node], [undefined, undefined, undefined]);
    await withOrcaDisabled(async () => assert.deepEqual(await open(bots, orcaOnly), FORBIDDEN()));
  });

  it("所有者：类型筛选、按类型的新建入口与引导参数", async () => {
    const all = await rendered(world.cast.owner);
    assert.deepEqual(all.filters, ["/settings/bots", "/settings/bots?kind=webhook", "/settings/bots?kind=ai", "/settings/bots?kind=orca"]);
    assert.deepEqual([all.list.kind, all.create?.autoOpen], [null, null]);
    assert.ok(all.list.grantMembers.length > 0, "拥有 Orca Bot 时才下发可授权成员");
    assert.deepEqual((await rendered(world.cast.owner, { kind: "webhook" })).create?.kinds, ["webhook"]);
    const guided = await rendered(world.cast.owner, { new: "ai", provider: "p1" });
    assert.deepEqual([guided.create?.autoOpen, guided.create?.presetProviderId], ["ai", "p1"]);
    const deep = await rendered(world.cast.owner, { bot: world.bots.webhook.userId, tab: "logs" });
    assert.deepEqual([deep.list.initialBot, deep.list.initialTab], [world.bots.webhook.userId, "logs"]);
  });

  it("深链指向别人的私有机器人：列表里没有它，不会打开", async () => {
    for (const role of ["other", "superAdmin"] as const) {
      const page = await rendered(world.cast[role], { bot: world.bots.webhook.userId, tab: "logs" });
      for (const key of ["webhook", "aiPrivate", "hermesPrivate", "orca"] as const) assertNoLeak([page.list.entries, page.create, page.catalog], markersOf(key), `${ROLE_LABEL[role]} × ${BOT_LABEL[key]}`);
    }
  });

  it("Orca 模型目录：有 webhook:use 就有按钮；同步密钥只给 settings:orca_catalog", async () => {
    const member = await rendered(world.cast.owner);
    assert.deepEqual([member.catalog?.isAdmin, member.catalog?.syncKey], [false, null]);
    const admin = await rendered(world.cast.superAdmin);
    assert.equal(admin.catalog?.isAdmin, true);
    assert.equal((await rendered(world.cast.owner, { kind: "ai" })).catalog, undefined);
  });

  it("Orca 节点接入沿用原对话框，只给 orca:admin", async () => {
    assert.ok((await rendered(world.cast.superAdmin, { kind: "orca" })).node);
    assert.equal((await rendered(world.cast.useGrantee, { kind: "orca" })).node, undefined);
  });

  it("插件关闭：没有 Orca 筛选与新建类型；?kind=orca 按「全部」显示，不提示有这类机器人", async () => {
    await withOrcaDisabled(async () => {
      for (const query of [{}, { kind: "orca" }] as Query[]) {
        const page = await rendered(world.cast.superAdmin, query);
        assert.deepEqual(page.filters, ["/settings/bots", "/settings/bots?kind=webhook", "/settings/bots?kind=ai"]);
        assert.deepEqual([page.list.kind, page.create?.kinds, page.node], [null, ["webhook", "ai"], undefined]);
      }
    });
  });
});

describe("P3 旧地址永久重定向（308）", () => {
  const ai = AiSettingsPage as PageFn;
  const permanent = (redirect: string) => ({ redirect, status: 308 });

  it("/settings/webhooks → Webhook 筛选", async () => {
    assert.deepEqual(await open(WebhooksPage as PageFn, null), permanent("/settings/bots?kind=webhook"));
  });

  it("/settings/ai 的 Agent 页签（不带 tab、tab=agents、未知 tab）→ AI 筛选，并带上旧的新建引导参数", async () => {
    for (const query of [{}, { tab: "agents" }, { tab: "whatever" }] as Query[]) assert.deepEqual(await open(ai, world.cast.owner, query), permanent("/settings/bots?kind=ai"));
    assert.deepEqual(await open(ai, world.cast.owner, { tab: "agents", new: "agent", provider: "p1" }), permanent("/settings/bots?kind=ai&new=ai&provider=p1"));
  });

  it("其余页签留在「AI 模型服务」：有权限的能打开，没有权限的提示 ai:use", async () => {
    for (const tab of ["hermes", "providers", "mcp"]) {
      assert.ok("tree" in (await open(ai, world.cast.owner, { tab })), tab);
      assert.deepEqual(await open(ai, nobody, { tab }), FORBIDDEN("ai:use"));
    }
  });
});

describe("P3 入口：导航与「我的」页", () => {
  const canOpen = async (user: V5User) => canOpenBotSettings(db, await actorOf(user));

  it("与页面能否打开一致", async () => {
    for (const role of ROLES) assert.equal(await canOpen(world.cast[role]), true, ROLE_LABEL[role]);
    assert.deepEqual([await canOpen(nobody), await canOpen(orcaOnly)], [false, true]);
    await withOrcaDisabled(async () => {
      assert.equal(await canOpen(orcaOnly), false);
      const viewer = await actorOf(orcaOnly);
      assert.deepEqual(await orcaTablesTouchedBy(() => canOpenBotSettings(db, viewer)), []);
    });
  });
});
