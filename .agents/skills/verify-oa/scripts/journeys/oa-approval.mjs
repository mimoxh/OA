// Journey: OA approval — dev@demo.com submits a 通用审批 from 审批中心; their manager pm@demo.com approves it.
// Proves: flow picker → dynamic form → submit (ApprovalInstance + ApprovalTask rows, approver notified),
// approver decision through the DecisionBar dialog (instance APPROVED, task comment stored, applicant notified),
// and the applicant's detail page showing the final state.
import { setTimeout as sleep } from "node:timers/promises";

/**
 * The applicant's result notification for this approval: exactly one notification that did not exist before the
 * decision (beforeIds), with the instance link, type "approval", the approver as actor and the approved-title text
 * written by finalize() in src/lib/services/approval.ts.
 */
export function applicantResultCheck({ sql, applicantId, approverId, instanceId, title, beforeIds }) {
  if (!Array.isArray(beforeIds)) throw new Error("applicantResultCheck needs the applicant's notification ids from before the decision");
  const before = new Set(beforeIds);
  const want = { type: "approval", link: `/oa/approvals/${instanceId}`, actorId: approverId, title: `你的「${title}」已审批通过` };
  const rows = sql(`SELECT id, type, title, body, link, actorId, createdAt FROM "Notification" WHERE userId=? ORDER BY createdAt`, [applicantId]).filter((r) => !before.has(r.id));
  const match = rows.filter((r) => r.type === want.type && r.link === want.link && r.actorId === want.actorId && r.title === want.title);
  return { ok: match.length === 1, rows, match, want, msg: `exactly one new result notification for the applicant matching ${JSON.stringify(want)} (new: ${rows.length}, matching: ${match.length})` };
}

export default async function journey({ page, actor, login, sql, save, fact, assert }) {
  const users = Object.fromEntries(sql(`SELECT email, id, name FROM "User" WHERE email IN ('dev@demo.com','pm@demo.com')`).map((u) => [u.email, u]));
  const dev = users["dev@demo.com"];
  const pm = users["pm@demo.com"];
  const title = `verify-oa 通用审批 ${new Date().toISOString()}`;
  const content = "verify-oa: 申请测试环境一台，用于验证审批流。";
  const comment = "verify-oa: 同意";
  fact("title", title);

  // applicant: 审批中心 → 发起审批 → 通用审批 → fill → submit
  await login("dev@demo.com");
  await page.goto("/oa/approvals");
  await page.shot("applicant-approvals");
  await page.click("text=发起审批");
  await page.waitForUrl(/\/oa\/approvals\/new$/);
  await page.click("text=通用审批");
  await page.waitForUrl(/flow=general/);
  await page.fill("label=审批标题", title);
  await page.fill("label=审批内容", content);
  await page.shot("applicant-form-filled");
  await page.click("text=提交审批");
  await page.waitForUrl(/\/oa\/approvals\/c[a-z0-9]{20,}$/);
  await page.waitForText(title);
  await page.shot("applicant-submitted");

  const inst = sql(`SELECT id, no, status, applicantId, currentStep, formData FROM "ApprovalInstance" WHERE title=?`, [title]);
  assert(inst.length === 1, `one ApprovalInstance with the title (got ${inst.length})`);
  assert(inst[0].applicantId === dev.id && inst[0].status === "PENDING", `instance PENDING by dev (got ${inst[0].status})`);
  assert(JSON.parse(inst[0].formData).content === content, "formData.content stored as typed");
  const tasks1 = sql(`SELECT step, stepName, approverId, status FROM "ApprovalTask" WHERE instanceId=?`, [inst[0].id]);
  assert(tasks1.length === 1 && tasks1[0].approverId === pm.id && tasks1[0].status === "PENDING", "one pending task for pm (dev's department manager)");
  const notifPm = sql(`SELECT type, title, link FROM "Notification" WHERE userId=? AND link LIKE ?`, [pm.id, `%${inst[0].id}%`]);
  assert(notifPm.length >= 1, "pm got a notification linking to the instance");
  save("db-after-submit.json", { instance: inst[0], tasks: tasks1, notifications: notifPm });
  fact("instanceId", inst[0].id);
  fact("instanceNo", inst[0].no);

  // approver: open from 审批中心, approve with a comment
  const approver = await actor("pm", "pm@demo.com");
  await approver.goto("/oa/approvals");
  await approver.shot("approver-list");
  await approver.click(`text=${title}`);
  await approver.waitForUrl(new RegExp(`/oa/approvals/${inst[0].id}$`));
  await approver.waitFor("css=[data-decision-bar]");
  await approver.shot("approver-detail");
  // the applicant's notifications before the decision: the result notification must be a new row
  const beforeIds = sql(`SELECT id FROM "Notification" WHERE userId=?`, [dev.id]).map((r) => r.id);
  await approver.click("text=同意");
  await approver.waitFor("css=[role=dialog] textarea");
  await approver.fill("css=[role=dialog] textarea", comment);
  await approver.shot("approver-dialog");
  await approver.click("text=确认同意");
  await approver.waitFor("css=[data-decision-bar]", { state: "hidden", timeout: 30_000 });
  await approver.shot("approver-after");

  let final;
  for (let i = 0; i < 20; i++) {
    final = sql(`SELECT status, finishedAt FROM "ApprovalInstance" WHERE id=?`, [inst[0].id])[0];
    if (final.status !== "PENDING") break;
    await sleep(250);
  }
  const tasks2 = sql(`SELECT step, approverId, status, comment, actedAt FROM "ApprovalTask" WHERE instanceId=?`, [inst[0].id]);
  const result = applicantResultCheck({ sql, applicantId: dev.id, approverId: pm.id, instanceId: inst[0].id, title, beforeIds });
  const notifDev = { before: beforeIds.length, new: result.rows, matching: result.match };
  save("db-after-approve.json", { instance: final, tasks: tasks2, applicantNotifications: notifDev });
  assert(final.status === "APPROVED" && final.finishedAt != null, `instance APPROVED with finishedAt (got ${final.status})`);
  assert(tasks2[0].status === "APPROVED" && tasks2[0].comment === comment, "task APPROVED with the typed comment");
  assert(result.ok, result.msg);

  // applicant sees the final state on reload
  await page.goto(`/oa/approvals/${inst[0].id}`);
  await page.waitForText("已通过");
  await page.waitForText(comment);
  await page.shot("applicant-sees-approved");
}
