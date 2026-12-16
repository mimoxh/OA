// Journey（feature-inventory 变体）: PMS — pm@demo.com creates a task in project 协作平台 2.0 开发 and assigns it to dev@demo.com.
// Proves: project list → project board → 新建任务 dialog (title, priority, assignee) → Task row with the chosen
// fields, assignee notified, and the assignee seeing it under 我的任务.
import { setTimeout as sleep } from "node:timers/promises";

export default async function journey({ page, actor, login, sql, save, fact, assert }) {
  const project = sql(`SELECT id, code, name FROM "Project" WHERE name='协作平台 2.0 开发'`)[0];
  assert(project, "seed has project 协作平台 2.0 开发");
  const dev = sql(`SELECT id FROM "User" WHERE email='dev@demo.com'`)[0];
  const pm = sql(`SELECT id FROM "User" WHERE email='pm@demo.com'`)[0];
  const title = `verify-oa 任务 ${new Date().toISOString()}`;
  fact("projectId", project.id);
  fact("title", title);

  await login("pm@demo.com");
  // 与 verify-oa 自带的 pms-create-task 相同，只是直接打开项目页：基线上点击项目卡片不跳转（该 journey 在 7552f19 上同样失败）
  await page.goto(`/pms/projects/${project.id}`);
  // next dev 下项目页的客户端代码编译与水合可能要几十秒；水合前按钮没有事件处理器，点击无效
  for (let i = 0; i < 240; i++) {
    const hydrated = await page.eval(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('新建任务')); return !!b && Object.keys(b).some((k) => k.startsWith('__reactProps')); })()`);
    if (hydrated) break;
    await sleep(500);
  }
  await page.shot("project-board");
  const before = sql(`SELECT COUNT(*) AS n FROM "Task" WHERE projectId=?`, [project.id])[0].n;

  await page.click("text=新建任务");
  await page.waitFor("text=创建任务");
  await page.fill("label=标题", title);
  await page.selectOption("label=优先级", "高");
  await page.selectOption("label=负责人", "孙浩");
  await page.shot("task-dialog-filled");
  await page.click("text=创建任务");
  await page.waitFor("text=创建任务", { state: "hidden", timeout: 30_000 });
  await page.waitForText(title);
  await page.shot("task-created");

  let rows = [];
  for (let i = 0; i < 20 && rows.length === 0; i++) {
    rows = sql(`SELECT id, no, projectId, title, status, priority, assigneeId, reporterId FROM "Task" WHERE title=?`, [title]);
    if (!rows.length) await sleep(250);
  }
  const after = sql(`SELECT COUNT(*) AS n FROM "Task" WHERE projectId=?`, [project.id])[0].n;
  const notif = sql(`SELECT type, title, link FROM "Notification" WHERE userId=? AND title LIKE ?`, [dev.id, `%${title}%`]);
  save("db-after-create.json", { task: rows, projectTaskCount: { before, after }, assigneeNotifications: notif });
  assert(rows.length === 1, `one Task row with the title (got ${rows.length})`);
  assert(rows[0].projectId === project.id, "task belongs to the project");
  assert(rows[0].priority === "HIGH", `priority HIGH (got ${rows[0].priority})`);
  assert(rows[0].assigneeId === dev.id, "assignee is dev@demo.com (孙浩)");
  assert(rows[0].reporterId === pm.id, "reporter is pm@demo.com");
  assert(after === before + 1, `project task count +1 (${before} → ${after})`);
  assert(notif.length >= 1, "assignee received a notification mentioning the task");
  fact("taskId", rows[0].id);

  const assignee = await actor("dev", "dev@demo.com");
  await assignee.goto("/pms/my-tasks");
  await assignee.waitForText(title);
  await assignee.shot("assignee-my-tasks");
}
