// OA 工作流 v2 #108 浏览器走查：每月 / cron 与接下来 5 次预览、事件条件、固定输入、改版警告、触发历史与运行详情，以及窄窗口下的表单。
// 会往 verify-oa 自己的隔离实例的库里写流程与历史，不要对别的实例运行。
//   node .agents/skills/verify-oa/scripts/oa-verify.mjs launch --slot 7
//   node .agents/skills/verify-oa/scripts/oa-verify.mjs drive tests/workflow/cdp/triggers.mjs --slot 7
import Database from "better-sqlite3";
import { waitUntil } from "../../wait.ts";

const fields = (...keys) => keys.map((key) => ({ key, label: key, type: { type: "string" }, required: true }));
const definition = (f) => JSON.stringify({
  schemaVersion: 1,
  nodes: [{ id: "start", type: "start", name: "开始", position: { x: 0, y: 0 }, config: { fields: f } }, { id: "end", type: "end", name: "结束", position: { x: 360, y: 0 }, config: { outputs: [] } }],
  edges: [{ id: "e", source: "start", target: "end" }],
});

export default async function journey({ page, login, sql, fact, assert }) {
  const file = sql("PRAGMA database_list").find((d) => d.name === "main").file;
  assert(file.includes(".verify-instances"), "只写隔离实例的库");
  const write = (text, ...params) => {
    const db = new Database(file, { timeout: 5000 });
    try {
      db.prepare(text).run(...params);
    } finally {
      db.close();
    }
  };
  const until = async (what, fn) => {
    const ok = await waitUntil(fn, what, 15_000).then(() => true, () => false);
    assert(ok, what);
  };
  const wf = `trg${Date.now()}`;
  const now = new Date().toISOString();
  const [{ id: admin }] = sql(`SELECT id FROM "User" WHERE email = 'admin@demo.com'`);
  write(`INSERT INTO "Workflow" (id, name, ownerId, draftJson, updatedAt) VALUES (?, '触发走查', ?, ?, ?)`, wf, admin, definition(fields("topic")), now);
  const triggers = () => sql(`SELECT * FROM "WorkflowTrigger" WHERE workflowId = '${wf}' ORDER BY createdAt`);

  const openDrawer = async () => {
    await page.goto(`/workflows/${wf}`);
    await page.click("text=触发");
    await page.waitFor("css=[data-workflow-triggers]");
  };
  const pick = (name, value) =>
    page.eval(`(() => { const el = document.querySelector('[data-trigger-form] select[name="${name}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  const preview = () => page.eval(`[...document.querySelectorAll('[data-schedule-preview="ready"] li')].map((li) => li.textContent)`);
  const add = () => page.click("text=添加触发");
  const save = async (count) => {
    await page.click(`css=[data-trigger-form] button[type="submit"]`);
    await until(`保存成功，共 ${count} 个`, async () => triggers().length === count && !(await page.exists("css=[data-trigger-form]")) && (await page.exists(`css=[data-workflow-triggers="${count}"]`)));
  };

  await login();
  page.timeout = 30_000;
  await openDrawer();

  // 每月最后一天 + 固定输入
  await add();
  await pick("schedule", "MONTHLY");
  await pick("day", "last");
  await until("每月最后一天预览 5 次", async () => (await preview()).length === 5);
  fact("monthly", await preview());
  await page.fill(`css=textarea[name="fixedInput"]`, "不是 JSON");
  await page.waitForText("应为 JSON 对象");
  await page.fill(`css=textarea[name="fixedInput"]`, '{"topic": "周报"}');
  await page.shot("01-monthly");
  await save(1);

  // cron：太密的给出原因，合法的预览 5 次
  await add();
  await pick("schedule", "CRON");
  await page.fill(`css=input[name="expression"]`, "*/2 * * * *");
  await page.waitForText("间隔不能少于 5 分钟");
  await page.shot("02-cron-too-often");
  await page.fill(`css=input[name="expression"]`, "0 9 * * 1");
  await until("cron 预览 5 次", async () => (await preview()).length === 5);
  await page.click(`css=[data-trigger-form] button[type="submit"]`);
  await page.waitForText("topic（topic） 为必填");
  assert(triggers().length === 1, "缺必填输入时没有保存");
  await page.fill(`css=textarea[name="fixedInput"]`, '{"topic": "例会"}');
  await page.shot("03-cron");
  await save(2);

  // 事件条件
  await add();
  await pick("kind", "EVENT");
  await pick("event", "task.status_changed");
  await page.click("text=添加条件");
  await pick("condition-0-field", "to");
  await pick("condition-0-value", "DONE");
  await page.click("text=添加条件");
  await pick("condition-1-field", "title");
  await page.fill(`css=input[name="condition-1-value"]`, "发布");
  await page.fill(`css=textarea[name="fixedInput"]`, '{"topic": "任务完成"}');
  await page.shot("04-conditions");
  await save(3);
  const event = triggers()[2];
  assert(event.eventType === "task.status_changed" && event.conditionsJson === '[{"field":"to","op":"eq","value":"DONE"},{"field":"title","op":"contains","value":"发布"}]', "条件按字段、关系、值保存");
  await page.waitForText("变更后状态等于「已完成」，且标题包含「发布」");

  // 改版后多一个必填；五种历史
  write(`UPDATE "Workflow" SET draftJson = ? WHERE id = ?`, definition(fields("topic", "dept")), wf);
  write(`INSERT INTO "WorkflowRun" (id, workflowId, definitionJson, mode, triggerKind, runAsUserId, status) VALUES (?, ?, ?, 'LIVE', 'EVENT', ?, 'SUCCEEDED')`, `${wf}run`, wf, definition([]), admin);
  ["fired", "unmet", "missed", "duplicate", "failed"].forEach((status, i) =>
    write(`INSERT INTO "WorkflowTriggerHistory" (id, workflowId, triggerId, kind, status, runId, eventType, detail, createdAt) VALUES (?, ?, ?, 'EVENT', ?, ?, 'task.status_changed', ?, ?)`, `${wf}h${i}`, wf, event.id, status, status === "fired" || status === "duplicate" ? `${wf}run` : null, status === "failed" ? "没有可运行的版本" : null, new Date(Date.now() - i * 60_000).toISOString()),
  );
  await openDrawer();
  await page.waitFor("css=[data-trigger-input-problems]");
  const red = await page.eval(`[...document.querySelectorAll('[data-trigger-input-problems]')].map((el) => [el.textContent.includes("dept"), getComputedStyle(el).color, getComputedStyle(el.previousElementSibling).color])`);
  assert(red.length === 3 && red.every(([dept, color, plain]) => dept && color !== plain), `改版后三个触发都标红（${JSON.stringify(red)}）`);
  await page.shot("05-warning");
  await page.waitFor(`css=[data-trigger-history="5"]`);
  await page.eval(`document.querySelector('[data-trigger-history]').scrollIntoView({ block: "end" })`);
  await page.shot("06-history");
  const links = await page.eval(`[...document.querySelectorAll('[data-trigger-history] a')].map((a) => a.getAttribute("href"))`);
  assert(links.length === 2 && links.every((h) => h === `/workflows/${wf}/runs/${wf}run`), "已触发与重复都能打开运行");

  // 手机上没有画布和这个抽屉，只看窄窗口
  await page.send("Emulation.setDeviceMetricsOverride", { width: 800, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.click(`css=[data-trigger="${event.id}"] button:nth-of-type(2)`);
  await page.waitFor("css=[data-trigger-conditions]");
  await page.shot("07-narrow-edit");
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(links[0]);
  await page.waitFor("css=[data-workflow-run]");
  await page.shot("08-run-detail");
}
