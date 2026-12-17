// 「主动消息」页签合一（规格 P4-2）：内置助手与 Hermes 用同一个面板，字段按运行时显示；页签只在打得开设置时出现。
import "./setup-db";
import { createBotWorld, newAgentBot, Outside, type BotWorld, type FixtureBot } from "./support";
import { actorOf, type V5User } from "../orca/v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BotDrawer } from "@/components/settings/bots/bot-drawer";
import { BotPushPanel, PushSettingsForm, type PushPanelView } from "@/components/settings/bots/push-panel";
import { loadProactiveView, saveProactiveConfig } from "@/lib/ai/agent-proactive";
import { loadPushConfigView, savePushConfig } from "@/lib/ai/hermes-push";
import { loadBotSettings } from "@/lib/bots/settings";
import { botDetailTabs, type BotEntry } from "@/lib/bots/settings-shared";
import { db } from "@/lib/db";

let outside: Outside;
let world: BotWorld;
let hermesShared: FixtureBot;

before(async () => {
  outside = await Outside.start();
  process.env.REALTIME_INTERNAL_URL = outside.url;
  world = await createBotWorld(outside);
  hermesShared = await newAgentBot(world.cast.aiAdmin, outside.url, { key: "aiShared", name: "全员爱马仕助手", visibility: "ALL", kind: "HERMES" });
});

after(async () => {
  await db.$disconnect();
  await outside.close();
});

const entriesOf = async (user: V5User) => (await loadBotSettings(db, await actorOf(user))).entries;
async function entryOf(user: V5User, bot: FixtureBot): Promise<BotEntry & { kind: "ai" }> {
  const entry = (await entriesOf(user)).find((e) => e.botUserId === bot.userId);
  assert.ok(entry?.kind === "ai", bot.name);
  return entry;
}

const router: AppRouterInstance = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as unknown as AppRouterInstance;

function render(view: PushPanelView, openedFrom?: string): string {
  const form = createElement(PushSettingsForm, { view, openedFrom, refresh: false, onSaved: () => undefined });
  return renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router }, form));
}

/** 断言 html 里出现 / 不出现哪些文字 */
function assertShows(html: string, shown: string[], hidden: string[]) {
  for (const text of shown) assert.ok(html.includes(text), `应显示「${text}」`);
  for (const text of hidden) assert.ok(!html.includes(text), `不应显示「${text}」`);
}

const COMMON = ["开启主动推送", "白名单目标", "添加「与我的私聊」", "勾选你所在的群聊", "每分钟最多", "每小时最多", "保存推送设置"];

async function builtinView(user: V5User, bot: FixtureBot): Promise<PushPanelView> {
  return { runtime: "builtin", ...(await loadProactiveView(db, await actorOf(user), bot.extensionId)) };
}

async function hermesView(user: V5User, bot: FixtureBot): Promise<PushPanelView & { runtime: "hermes" }> {
  const { hermesProfileId } = (await entryOf(user, bot)).agent;
  return { runtime: "hermes", ...(await loadPushConfigView(db, await actorOf(user), hermesProfileId!)) };
}

describe("P4 表单：公共字段相同，运行时专有字段各自显示", () => {
  it("共享的内置助手：多「允许成员设置个人提醒」，没有「发言助手」", async () => {
    const html = render(await builtinView(world.cast.aiAdmin, world.bots.aiShared));
    assertShows(html, [...COMMON, "允许成员设置个人提醒", "选择同事的私聊"], ["发言助手"]);
  });

  it("私有的内置助手：只能发给本人，不显示同事选择与个人提醒开关", async () => {
    const html = render(await builtinView(world.cast.owner, world.bots.aiPrivate));
    assertShows(html, [...COMMON, "私有助手只能发给你本人"], ["允许成员设置个人提醒", "选择同事的私聊", "发言助手"]);
  });

  it("Hermes：多「发言助手」，没有个人提醒；个人连接只能推送给本人", async () => {
    assertShows(render(await hermesView(world.cast.aiAdmin, hermesShared)), [...COMMON, "发言助手", hermesShared.name, "选择同事的私聊"], ["允许成员设置个人提醒"]);
    assertShows(render(await hermesView(world.cast.owner, world.bots.hermesPrivate)), [...COMMON, "发言助手", "个人连接只能推送给你本人"], ["允许成员设置个人提醒", "选择同事的私聊"]);
  });

  it("Hermes 还没选发言助手时，默认选中打开设置的那只；已经选过的不改", async () => {
    const base = await hermesView(world.cast.aiAdmin, hermesShared);
    const option = base.agentOptions[0];
    const view = { ...base, agentOptions: [option, { ...option, id: "agent-b", name: "助手乙" }] };
    const selected = (html: string) => /<option value="([^"]*)" selected=""/.exec(html)?.[1];
    assert.equal(selected(render({ ...view, pushAgentId: null }, "agent-b")), "agent-b");
    assert.equal(selected(render({ ...view, pushAgentId: null }, "不在可选范围里")), "");
    assert.equal(selected(render({ ...view, pushAgentId: option.id }, "agent-b")), option.id);
  });

  it("保存后的白名单在两种运行时下显示一致：目标名、默认目标与提示", async () => {
    const { owner } = world.cast;
    const actor = await actorOf(owner);
    const input = { enabled: true, targets: [{ kind: "dm" as const, refId: owner.id }] };
    const builtin = await saveProactiveConfig(db, actor, world.bots.aiPrivate.extensionId, input);
    const { profileId } = await hermesView(owner, world.bots.hermesPrivate);
    const hermes = await savePushConfig(db, actor, profileId, { ...input, pushAgentId: world.bots.hermesPrivate.extensionId });
    assertShows(render({ runtime: "builtin", ...builtin.view }), ["与我的私聊", "默认目标", "首次发送时自动创建私聊"], ["还没有目标"]);
    assertShows(render({ runtime: "hermes", ...hermes.view }), ["与我的私聊", "默认目标", "首次推送时自动创建私聊"], ["还没有目标"]);
  });
});

describe("P4 详情抽屉：「主动消息」页签", () => {
  type AnyElement = ReactElement<Record<string, unknown>, (props: Record<string, unknown>) => ReactNode>;

  /** 抽屉「主动消息」页签里渲染的面板参数 */
  function panelSource(entry: BotEntry): ComponentProps<typeof BotPushPanel>["source"] {
    const drawer = BotDrawer({ entry, tab: "proactive", onTabChange: () => undefined, agentForm: null, meId: "me", grantMembers: [] }) as AnyElement;
    const body = drawer.props.children as AnyElement;
    const panel = body.type(body.props);
    assert.ok(isValidElement(panel) && panel.type === BotPushPanel, "应直接显示统一的推送面板");
    return (panel.props as ComponentProps<typeof BotPushPanel>).source;
  }

  it("内置助手按助手配置，Hermes 按所绑定的 profile 配置，用同一个面板", async () => {
    const builtin = await entryOf(world.cast.owner, world.bots.aiPrivate);
    assert.deepEqual(panelSource(builtin), { runtime: "builtin", agentId: builtin.agent.id });
    const hermes = await entryOf(world.cast.owner, world.bots.hermesPrivate);
    assert.deepEqual(panelSource(hermes), { runtime: "hermes", profileId: hermes.agent.hermesProfileId, agentId: hermes.agent.id });
  });

  it("有这个页签的人都打得开设置；打不开的人没有页签", async () => {
    for (const user of Object.values(world.cast)) {
      const actor = await actorOf(user);
      for (const entry of await entriesOf(user)) {
        if (entry.kind !== "ai" || entry.agent.providerKind !== "HERMES") continue;
        const load = () => loadPushConfigView(db, actor, entry.agent.hermesProfileId!);
        if (botDetailTabs(entry).includes("proactive")) await load();
        else await assert.rejects(load(), /不存在或无权访问/, `${user.name} × ${entry.name}`);
      }
    }
  });

  it("还绑着系统级 Hermes 连接的存量私有助手：创建者不能管理该连接，不显示页签", async () => {
    const shared = await db.aiAgent.findUniqueOrThrow({ where: { id: hermesShared.extensionId } });
    const legacy = await newAgentBot(world.cast.owner, outside.url, { key: "hermesPrivate", name: "存量爱马仕助手", kind: "HERMES" });
    await db.aiAgent.update({ where: { id: legacy.extensionId }, data: { providerId: shared.providerId, hermesProfileId: shared.hermesProfileId } });
    const entry = await entryOf(world.cast.owner, legacy);
    assert.deepEqual([entry.manageable, entry.agent.needsProviderSwitch], [true, true]);
    assert.deepEqual(botDetailTabs(entry), ["info", "connection", "run"]);
    await assert.rejects(loadPushConfigView(db, await actorOf(world.cast.owner), entry.agent.hermesProfileId!), /不存在或无权访问/);
  });
});
