// Bridge 3.7.2 起规划 / 改稿 / 未绑定交付 / 会诊直接在 Orca 开话题，回执只带话题信息：
// 运行记为已转交，不停在规划中、不记失败、不出现空拍板卡；协同舱只留话题与入口，不写状态文案、不画流程条；
// 话题标题与会话只有 Bot 的所有者和被授权人看得到。
import "./setup-db";
import {
  actorOf, addBotMember, assertNoLeak, botMarkers, createUser, deliverPlan, enableOrcaAndPms, grantAs, mustCreateTask, mustFail, mustSucceed, RealtimeCapture,
  registerOwnerNode, runActionAs, seedProject, seedProjectBinding, taskDetailOf, taskRunOf, updateTaskAs,
  type OwnerNode, type SeededProject, type V5User,
} from "./v5-harness";
import { renderNode } from "../oa-5tasks/render";
import { all, byAttr, classesOf, textOf, type El } from "../oa-5tasks/support";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { requestBotConsultAction, retryOrcaRunAction, submitPlanFeedbackAction } from "@/app/(app)/orca/actions";
import { createElement } from "react";
import { TaskOrcaCockpit } from "@/components/orca/task-orca-cockpit";
import { db } from "@/lib/db";
import { moveTaskToProject } from "@/lib/pms/service";
import { ORCA_RUN_STATUS_META, type TaskOrcaRunDTO } from "@/lib/orca/types";

const HANDED_OFF_LABEL = "已转交 Orca（待你回复）";

let rt: RealtimeCapture;
let node: OwnerNode;
let owner: V5User;
let grantee: V5User;
let manager: V5User;
let member: V5User;
let superAdmin: V5User;
let bound: SeededProject;
let unbound: SeededProject;
let seq = 0;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权人");
  manager = await createUser("项目管理者");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  for (const bot of [node.bots.mimo, node.bots.docs]) await grantAs(owner, bot.id, grantee, "USE");
  const members = [{ user: owner, role: "owner" as const }, { user: grantee, role: "member" as const }, { user: member, role: "member" as const }];
  bound = await seedProject(manager, members);
  unbound = await seedProject(manager, members);
  await seedProjectBinding(bound, node);
  for (const p of [bound, unbound]) for (const bot of [node.bots.mimo, node.bots.docs]) mustSucceed(await addBotMember(owner, p.id, bot.id), "把 Bot 拉进项目");
});
after(async () => {
  await rt.close();
});

/** Bridge 3.7.2 的送达回执 */
function handoffReceipt(orcaBotId: string) {
  seq += 1;
  const orcaSessionId = `topic-session-${seq}`;
  const topicTitle = `[OA] HANDOFF-${seq} 话题标题${seq}`;
  return { handedOff: true, orcaSessionId, topicTitle, orcaBotId, session: { orcaSessionId, sessionKind: "bot_chat", orcaBotId, title: topicTitle, state: "waiting" } };
}

async function handOff(taskId: string, commandType: string, bot = node.bots.mimo) {
  const cmd = await node.bridge.nextTaskCommand(taskId, commandType);
  const receipt = handoffReceipt(bot.orcaBotId);
  const res = await node.bridge.complete(cmd.id, receipt);
  assert.equal(res.status, 200, res.text);
  return { commandId: cmd.id, ...receipt };
}

async function runSeenBy(viewer: V5User, taskId: string): Promise<TaskOrcaRunDTO> {
  const res = await taskRunOf(viewer, taskId);
  assert.equal(res.status, 200, res.text);
  assert.ok(res.body.run, "应能看到运行");
  return res.body.run as unknown as TaskOrcaRunDTO;
}

const plannedTask = async (title: string) => (await mustCreateTask(owner, bound.id, { title, assigneeId: node.bots.mimo.virtualUserId })).id;

/** 看不到这只 Bot 的人：任务可见，但整份任务详情与运行里没有话题标题、会话 id 与 Bot 身份 */
async function assertTopicHidden(taskId: string, topic: { orcaSessionId: string; topicTitle: string }, bot = node.bots.mimo) {
  const session = await db.orcaSession.findFirst({ where: { orcaSessionId: topic.orcaSessionId } });
  assert.ok(session, "话题会话应已入库");
  assert.equal(session.sharedProjectId, null, "话题会话不自动共享到项目");
  for (const [who, viewer] of [["项目管理者", manager], ["普通成员", member], ["超管", superAdmin]] as const) {
    const markers = [topic.topicTitle, topic.orcaSessionId, session.id, ...botMarkers(bot)];
    const detail = await taskDetailOf(viewer, taskId);
    assert.ok(detail, `${who}看得到任务`);
    assertNoLeak(detail, markers, `${who}的任务详情`);
    assertNoLeak((await taskRunOf(viewer, taskId)).text, markers, `${who}的运行接口`);
  }
  return session;
}

describe("task.plan_requested 转交回执", () => {
  it("运行记为已转交，没有失败、没有方案与拍板问题，所有者能打开话题", async () => {
    const id = await plannedTask("规划转交");
    const topic = await handOff(id, "task.plan_requested");
    const run = await runSeenBy(owner, id);
    assert.equal(run.status, "HANDED_OFF");
    assert.equal(ORCA_RUN_STATUS_META[run.status].label, HANDED_OFF_LABEL);
    assert.equal(run.statusText, HANDED_OFF_LABEL);
    assert.equal(run.lastError, null);
    assert.equal(run.pendingCommandCount, 0);
    assert.equal(run.currentPlanVersion, 0);
    assert.deepEqual([run.planRevisions, run.questions, run.refinedSpecMarkdown, run.planMarkdown], [[], [], null, null]);
    assert.equal(run.handoff?.topicTitle, topic.topicTitle);
    assert.equal(run.handoff?.sessionId, run.planSessionId);
    assert.equal(run.handoff?.href, `/messages?orcaBot=${node.bots.mimo.id}&topic=${run.planSessionId}`);
    assert.equal(run.events.at(-1)?.title, `已转交 Orca 话题「${topic.topicTitle}」，请在 Orca 中继续沟通`);
  });

  it("话题只给所有者和被授权人看；项目管理者、普通成员、超管只看到已转交", async () => {
    const id = await plannedTask("规划隔离");
    rt.drain();
    const topic = await handOff(id, "task.plan_requested");
    await rt.settle();
    const pushed = rt.drain().filter((p) => p.event.type === "orca.run.updated");
    assertNoLeak(pushed, [topic.topicTitle, topic.orcaSessionId], "实时推送");
    for (const p of pushed) for (const u of [manager, member, superAdmin]) assert.ok(!p.userIds.includes(u.id), "看不到 Bot 的人收不到运行推送");
    assert.equal((await runSeenBy(grantee, id)).handoff?.topicTitle, topic.topicTitle);
    await assertTopicHidden(id, topic);
    for (const viewer of [manager, member, superAdmin]) {
      const run = await runSeenBy(viewer, id);
      assert.equal(run.status, "HANDED_OFF");
      assert.equal(run.handoff, null);
      assert.equal(run.planSessionId, null);
      assert.equal(run.events.at(-1)?.title, "已转交 Orca，请在 Orca 中继续沟通");
      assert.equal(run.events.at(-1)?.payload, null);
    }
  });

  it("没拿到会话 id 也算转交：有标题、没有可打开的链接", async () => {
    const id = await plannedTask("无会话 id");
    const cmd = await node.bridge.nextTaskCommand(id, "task.plan_requested");
    const res = await node.bridge.complete(cmd.id, { handedOff: true, orcaSessionId: null, topicTitle: "[OA] X-1 无会话 id", orcaBotId: node.bots.mimo.orcaBotId, session: null });
    assert.equal(res.status, 200, res.text);
    const run = await runSeenBy(owner, id);
    assert.equal(run.status, "HANDED_OFF");
    assert.deepEqual(run.handoff, { topicTitle: "[OA] X-1 无会话 id", sessionId: null, href: `/messages?orcaBot=${node.bots.mimo.id}` });
  });

  it("再发一轮：换新指令、开新话题；看不到 Bot 的管理者不能代发", async () => {
    const id = await plannedTask("再发一轮");
    const first = await handOff(id, "task.plan_requested");
    mustFail(await runActionAs(manager, () => retryOrcaRunAction(id)), "forbidden", "看不到 Bot 的管理者再发一轮");
    mustSucceed(await runActionAs(owner, () => retryOrcaRunAction(id)), "再发一轮");
    const queued = await runSeenBy(owner, id);
    assert.equal(queued.status, "QUEUED");
    assert.equal(queued.handoff, null, "新一轮不带上一轮话题");
    const second = await handOff(id, "task.plan_requested");
    assert.notEqual(second.commandId, first.commandId);
    assert.equal((await runSeenBy(owner, id)).handoff?.topicTitle, second.topicTitle);
  });

  it("转交后把任务拖到别的状态再拖回待办，不会自动再开一个话题", async () => {
    const id = await plannedTask("状态流转");
    await handOff(id, "task.plan_requested");
    for (const status of ["IN_PROGRESS", "TODO"] as const) mustSucceed(await updateTaskAs(owner, id, { title: "状态流转", status }), `改为 ${status}`);
    assert.equal((await runSeenBy(owner, id)).status, "HANDED_OFF");
    assert.equal(await db.orcaCommand.count({ where: { taskId: id, commandType: "task.plan_requested" } }), 1);
  });
});

describe("task.plan_feedback 转交回执", () => {
  it("旧方案保留为记录，但不再等拍板；状态为已转交", async () => {
    const id = await plannedTask("补充意见");
    await deliverPlan(node, id);
    mustSucceed(await runActionAs(owner, () => submitPlanFeedbackAction(id, { answers: [], extraFeedback: "先做导出" })), "提交补充意见");
    const topic = await handOff(id, "task.plan_feedback");
    const run = await runSeenBy(owner, id);
    assert.equal(run.status, "HANDED_OFF");
    assert.equal(run.statusText, HANDED_OFF_LABEL);
    assert.equal(run.currentPlanVersion, 1);
    assert.equal(run.planRevisions.length, 1);
    assert.equal(run.handoff?.topicTitle, topic.topicTitle);
    await assertTopicHidden(id, topic);
  });
});

describe("task.deliver_requested 转交回执（项目没绑仓库）", () => {
  const deliveryTask = async (title: string) => (await mustCreateTask(owner, unbound.id, { title, assigneeId: node.bots.mimo.virtualUserId })).id;

  it("指令带上任务编号与项目，话题标题与消息才能写对", async () => {
    const id = await deliveryTask("载荷");
    const cmd = await node.bridge.nextTaskCommand(id, "task.deliver_requested");
    const task = await db.task.findUniqueOrThrow({ where: { id } });
    const payload = cmd.payload as Record<string, unknown>;
    assert.deepEqual([payload.taskCode, payload.projectCode, payload.projectName], [`${unbound.code}-${task.no}`, unbound.code, unbound.name]);
  });

  it("任务里出现已转交的话题入口，不写空评论；无关的人看不到话题", async () => {
    const id = await deliveryTask("交付转交");
    const topic = await handOff(id, "task.deliver_requested");
    const detail = await taskDetailOf(owner, id);
    assert.equal(detail?.orcaRun, null);
    assert.equal(detail?.task.comments.length, 0);
    const link = detail?.orcaLinks?.[0];
    assert.equal(detail?.orcaLinks?.length, 1);
    assert.equal(link?.handedOff, true);
    assert.equal(link?.sessionTitle, topic.topicTitle);
    assert.equal(link?.sessionHref, `/messages?orcaBot=${node.bots.mimo.id}&topic=${link?.sessionId}`);
    assert.ok(detail?.task.activity.some((a) => a.detail === "Orca Bot 已转交到 Orca 话题（待你回复），请在 Orca 中继续沟通"));
    await assertTopicHidden(id, topic);
    for (const viewer of [manager, member, superAdmin]) assert.deepEqual((await taskDetailOf(viewer, id))?.orcaLinks, []);
  });
});

describe("task.bot_consult 转交回执", () => {
  const consult = async (id: string) => mustSucceed(await runActionAs(owner, () => requestBotConsultAction(id, { botId: node.bots.docs.id, prompt: "看下交互" })), "发起会诊");

  it("主流程状态不变，会诊记录带话题入口，不写「已完成」的空报告评论", async () => {
    const id = await plannedTask("会诊转交");
    await deliverPlan(node, id);
    await consult(id);
    const topic = await handOff(id, "task.bot_consult", node.bots.docs);
    const run = await runSeenBy(owner, id);
    assert.equal(run.status, "AWAITING_APPROVAL");
    assert.equal(run.statusText, "专项会诊已转交 Orca（待你回复）");
    assert.equal(run.consultations.length, 1);
    const [c] = run.consultations;
    assert.equal(c.bodyMarkdown, null);
    assert.equal(c.handoff?.topicTitle, topic.topicTitle);
    assert.equal(c.handoff?.href, `/messages?orcaBot=${node.bots.docs.id}&topic=${c.relatedSessionId}`);
    assert.equal((await taskDetailOf(owner, id))?.task.comments.length, 0);
    await assertTopicHidden(id, topic, node.bots.docs);
    for (const viewer of [manager, member, superAdmin]) assert.equal((await runSeenBy(viewer, id)).consultations[0]?.handoff ?? null, null);
  });

  it("主流程已转交时再会诊：主话题的状态与转交时间不被会诊覆盖", async () => {
    const id = await plannedTask("已转交后会诊");
    const main = await handOff(id, "task.plan_requested");
    const before = await runSeenBy(owner, id);
    await consult(id);
    await handOff(id, "task.bot_consult", node.bots.docs);
    const run = await runSeenBy(owner, id);
    assert.equal(run.handoff?.topicTitle, main.topicTitle);
    assert.deepEqual([run.status, run.statusText, run.statusUpdatedAt], ["HANDED_OFF", HANDED_OFF_LABEL, before.statusUpdatedAt]);
    assert.equal(run.consultations.length, 1);
  });

  it("只为会诊建的运行：转交后显示已转交，不停在待触发", async () => {
    const { id } = await mustCreateTask(owner, bound.id, { title: "只会诊", assigneeId: owner.id });
    await consult(id);
    const topic = await handOff(id, "task.bot_consult", node.bots.docs);
    const run = await runSeenBy(owner, id);
    assert.equal(run.status, "HANDED_OFF");
    assert.equal(run.handoff?.topicTitle, topic.topicTitle);
    assert.equal(run.lastError, null);
  });
});

it("转交后的任务可以移到别的项目（没有在跑的流程）", async () => {
  const id = await plannedTask("移动项目");
  await handOff(id, "task.plan_requested");
  await assert.doesNotReject(async () => moveTaskToProject(db, await actorOf(manager), id, unbound.id));
});

describe("任务详情里的 Orca 区块", () => {
  const part = (el: El, attr: string): El | undefined => byAttr(el, attr)[0];
  const partText = (el: El, attr: string) => byAttr(el, attr).map(textOf).join("\n");

  /** 用查看者自己的任务详情数据渲染协同舱 */
  async function cockpit(viewer: V5User, id: string) {
    const d = await taskDetailOf(viewer, id);
    assert.ok(d);
    return renderNode(createElement(TaskOrcaCockpit, { taskId: id, projectId: d.project?.id, initialRun: d.orcaRun ?? null, dispatchOptions: d.orcaDispatchOptions ?? null, orcaLinks: d.orcaLinks, canHandoffToBot: d.canOrcaHandoff }));
  }

  /** 已转交后不再出现的东西：状态文案与圆点、四步流程条、派单方式、执行详情、状态栏 */
  function assertNoStatus(root: El, who: string) {
    const text = textOf(root);
    for (const gone of ["待你回复", "派单与摸底", "需求完善与拍板", "Worker", "PR 评审与合并回收", "执行详情", "执行失败"]) assert.ok(!text.includes(gone), `${who}：不应出现「${gone}」`);
    for (const attr of ["data-orca-stepper", "data-orca-status-text", "data-orca-cockpit-mode", "data-orca-exec-details-toggle", "data-orca-approval-box"]) assert.equal(part(root, attr), undefined, `${who}：${attr}`);
    assert.deepEqual(all(root, (e) => classesOf(e).some((c) => c === "animate-spin" || c.startsWith("bg-[var(--dot-"))), [], `${who}：没有转圈与状态圆点`);
  }

  it("已转交：只留标题、Bot、仓库、话题标题、打开话题与「再发一轮」，会诊与时间线还在", async () => {
    const id = await plannedTask("界面转交");
    const topic = await handOff(id, "task.plan_requested");
    const run = await runSeenBy(owner, id);
    const root = await cockpit(owner, id);
    assertNoStatus(root, "所有者");
    const header = partText(root, "data-orca-cockpit-header");
    for (const kept of ["Orca 研发协同舱", node.bots.mimo.name, `${run.targetRepo.displayName}@${run.baseBranch}`]) assert.ok(header.includes(kept), kept);
    assert.equal(partText(root, "data-orca-handoff").replace(/\s+/g, ""), `${topic.topicTitle}再发一轮打开话题`.replace(/\s+/g, ""));
    assert.ok(part(root, "data-orca-consult-section"));
    assert.ok(part(root, "data-orca-events-timeline"));
    assert.equal(part(root, "data-orca-handoff-open")?.attrs.href, run.handoff?.href);
    assert.equal(partText(root, "data-orca-retry-run").trim(), "再发一轮");
  });

  it("没转交的运行照旧显示状态与四步流程条", async () => {
    const root = await cockpit(owner, await plannedTask("还在排队"));
    assert.ok(partText(root, "data-orca-cockpit-header").includes(ORCA_RUN_STATUS_META.QUEUED.label));
    assert.ok(part(root, "data-orca-stepper"));
    assert.ok(part(root, "data-orca-cockpit-mode"));
  });

  it("看不到 Bot 的人：没有话题、链接、Bot 名（占位名也没有），也没有空的状态圆点和点了必失败的「再发一轮」", async () => {
    const id = await plannedTask("界面隔离");
    const topic = await handOff(id, "task.plan_requested");
    for (const viewer of [manager, member, superAdmin]) {
      const root = await cockpit(viewer, id);
      assertNoStatus(root, viewer.name);
      const header = partText(root, "data-orca-cockpit-header");
      assert.ok(header.includes("Orca 研发协同舱"));
      for (const hidden of ["Orca Bot", node.bots.mimo.name]) assert.ok(!header.includes(hidden), hidden);
      assert.ok(!textOf(root).includes(topic.topicTitle));
      assert.equal(part(root, "data-orca-handoff"), undefined);
      assert.equal(part(root, "data-orca-handoff-open"), undefined);
      assert.equal(part(root, "data-orca-retry-run"), undefined);
    }
  });

  it("会诊记录与未绑定仓库的任务也给出话题标题和入口", async () => {
    const id = await plannedTask("界面会诊");
    await deliverPlan(node, id);
    mustSucceed(await runActionAs(owner, () => requestBotConsultAction(id, { botId: node.bots.docs.id, prompt: "看下文档" })), "发起会诊");
    const consulted = await handOff(id, "task.bot_consult", node.bots.docs);
    const reports = part(await cockpit(owner, id), "data-orca-consult-reports");
    assert.ok(reports && textOf(reports).includes(consulted.topicTitle));
    assert.ok(part(reports, "data-orca-handoff-open"));

    const { id: loose } = await mustCreateTask(owner, unbound.id, { title: "界面交付", assigneeId: node.bots.mimo.virtualUserId });
    const delivered = await handOff(loose, "task.deliver_requested");
    const root = await cockpit(owner, loose);
    assertNoStatus(root, "未绑定仓库");
    const links = part(root, "data-orca-task-links");
    assert.ok(links);
    assert.equal(textOf(links).replace(/\s+/g, ""), `${node.bots.mimo.name}·话题『${delivered.topicTitle}』打开话题`.replace(/\s+/g, ""));
    assert.ok(part(links, "data-orca-task-link-open"));
  });

  it("未绑定仓库、没拿到会话 id：所有者看到 Bot 名，看不到 Bot 的人连空行都没有", async () => {
    const { id } = await mustCreateTask(owner, unbound.id, { title: "无会话交付", assigneeId: node.bots.mimo.virtualUserId });
    const cmd = await node.bridge.nextTaskCommand(id, "task.deliver_requested");
    const res = await node.bridge.complete(cmd.id, { handedOff: true, orcaSessionId: null, topicTitle: "[OA] X-2 无会话 id", orcaBotId: node.bots.mimo.orcaBotId, session: null });
    assert.equal(res.status, 200, res.text);
    assert.equal(partText(await cockpit(owner, id), "data-orca-task-links").trim(), node.bots.mimo.name);
    for (const viewer of [manager, member, superAdmin]) assert.equal(part(await cockpit(viewer, id), "data-orca-task-links"), undefined, viewer.name);
  });
});
