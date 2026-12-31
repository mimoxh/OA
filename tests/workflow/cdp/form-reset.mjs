// 工作流设置的新建、编辑表单每次打开都从头填：不带上次的凭据、内网开关与方法勾选，也不串到别的记录
// 对隔离实例运行：
//   node .agents/skills/verify-oa/scripts/oa-verify.mjs drive tests/workflow/cdp/form-reset.mjs --slot 7
import { waitUntil } from "../../wait.ts";

const SECRET = "leftover-7QRS";
const KINDS = [
  { name: "HTTP 连接", tab: "http", add: "添加连接", form: "workflow-connection", row: "data-workflow-connection", table: "WorkflowConnection", url: "baseUrl" },
  { name: "MCP Server", tab: "mcp", add: "添加 MCP Server", form: "workflow-mcp-server", row: "data-workflow-mcp-server", table: "WorkflowMcpServer", url: "url" },
  { name: "外部数据库", tab: "databases", add: "添加数据库", form: "workflow-database", row: "data-workflow-database", table: "WorkflowDatabase", url: "host" },
];

export default async function journey({ page, login, sql, fact, assert }) {
  const problems = [];
  const until = async (what, fn) => assert(await waitUntil(fn, what, 20_000).then(() => true, () => false), what);
  // 记下全部问题再失败，一次就能看清哪几个表单有问题
  const check = (ok, what) => (ok ? assert(true, what) : problems.push(what));
  /** 表单里全部控件的值；勾选框用标签文字作名称 */
  const values = (form) =>
    page.eval(`Object.fromEntries([...document.querySelectorAll('#${form} input, #${form} select, #${form} textarea')].map((el, i) => [el.name || el.closest('label')?.innerText.trim() || el.getAttribute('aria-label') || i, el.type === 'checkbox' ? el.checked : el.value]))`);
  const opened = async (form) => {
    await page.waitFor(`css=#${form}`);
    await until("对话框打开", () => page.eval("document.querySelector('[role=dialog]').getAnimations().every((a) => a.playState === 'finished')"));
  };
  const closed = () => until("对话框关闭", async () => !(await page.eval("!!document.querySelector('[role=dialog]')")));
  const choose = (form, name, value) =>
    page.eval(`(() => { const el = document.querySelector('#${form} select[name="${name}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  const field = (form, name) => `css=#${form} [name="${name}"]`;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  await login();
  for (const k of KINDS) {
    const edit = async (id) => {
      await page.click(`css=[${k.row}="${id}"] button:has(.lucide-pencil)`);
      await opened(k.form);
    };
    const cancel = async () => {
      await page.click("text=取消");
      await closed();
    };
    const rows = () => sql(`SELECT id, name FROM "${k.table}" ORDER BY createdAt`);
    const fillNew = async (name) => {
      await page.fill(field(k.form, "name"), name);
      await page.fill(field(k.form, k.url), k.url === "host" ? "127.0.0.1" : "http://127.0.0.1:9/api");
      if (k.url === "host") {
        await page.fill(field(k.form, "database"), "d");
        await page.fill(field(k.form, "username"), "u");
      } else {
        await choose(k.form, "authKind", "HEADER");
        await page.fill(field(k.form, "authName"), "X-Api-Key");
      }
      await page.fill(field(k.form, "secret"), SECRET);
      if (k.tab === "http") {
        await page.fill(field(k.form, "prefixes"), "/tickets");
        await page.click("text=DELETE");
      }
      await page.click("text=允许访问内网");
      assert((await values(k.form))["允许访问内网"] === true, `${k.name}：已勾选允许访问内网`);
    };

    await page.goto(`/settings/workflow?tab=${k.tab}`);
    await page.click(`text=${k.add}`);
    await opened(k.form);
    const blank = await values(k.form);
    assert(blank["允许访问内网"] === false && !blank.name && !blank[k.url], `${k.name}：首次打开是空表单`);
    await fillNew(`${k.name}甲`);
    await page.click(`css=button[form="${k.form}"]`);
    await closed();
    await until(`${k.name}：保存成功`, async () => rows().length === 1);

    await page.click(`text=${k.add}`);
    await opened(k.form);
    await page.shot(`${k.tab}-reopened`);
    // 新表单没有选认证方式时密码框不显示，选上再看有没有残留
    const again = await values(k.form);
    check(same(again, blank), `${k.name}：保存后再次新建是空表单`);
    if (k.url !== "host") {
      await choose(k.form, "authKind", "HEADER");
      await page.waitFor(field(k.form, "secret"));
    }
    check(!(await values(k.form)).secret, `${k.name}：再次新建没有上次的凭据`);

    // 填到一半取消，再打开也是空的
    await cancel();
    await page.goto(`/settings/workflow?tab=${k.tab}`);
    await page.click(`text=${k.add}`);
    await opened(k.form);
    await fillNew("取消的");
    await cancel();
    await page.click(`text=${k.add}`);
    await opened(k.form);
    check(same(await values(k.form), blank), `${k.name}：取消后再次新建是空表单`);
    await cancel();

    // 第二条：编辑甲时输入的临时密码不能带到乙，也不能留在甲
    await page.goto(`/settings/workflow?tab=${k.tab}`);
    await page.click(`text=${k.add}`);
    await opened(k.form);
    await fillNew(`${k.name}乙`);
    await page.click(`css=button[form="${k.form}"]`);
    await closed();
    await until(`${k.name}：保存第二条`, async () => rows().length === 2);
    const [a, b] = rows();
    await until(`${k.name}：列表出现第二条`, () => page.exists(`css=[${k.row}="${b.id}"]`));
    await edit(a.id);
    const saved = await values(k.form);
    check(saved.name === a.name && saved["允许访问内网"] === true && saved.secret === "", `${k.name}：编辑时回填已保存的内容，密码留空`);
    await page.fill(field(k.form, "name"), "没保存的名称");
    await page.fill(field(k.form, "secret"), SECRET);
    await cancel();
    await edit(b.id);
    const other = await values(k.form);
    check(other.name === b.name && other.secret === "", `${k.name}：编辑另一条时没有串值`);
    await cancel();
    await edit(a.id);
    check(same(await values(k.form), saved), `${k.name}：取消编辑后再打开，恢复成已保存的内容`);
    await page.shot(`${k.tab}-edit`);
    await cancel();
  }

  // Skill 没有凭据，但参数与配置同样不能残留
  const S = "workflow-skill";
  const openNew = async () => {
    await page.click("text=添加 Skill");
    await opened(S);
  };
  const [{ id: connectionId }] = sql(`SELECT id FROM "WorkflowConnection" ORDER BY createdAt`);
  await page.goto("/settings/workflow?tab=skills");
  await openNew();
  const blank = await values(S);
  const fillSkill = async (name) => {
    await page.fill(field(S, "name"), name);
    await page.fill(field(S, "description"), "残留的说明");
    await choose(S, "kind", "http");
    await page.waitFor(field(S, "connectionId"));
    await choose(S, "connectionId", connectionId);
    await page.fill(field(S, "url"), "/tickets");
  };
  await fillSkill("第一个 Skill");
  await page.shot("skills-filled");
  await page.click(`css=button[form="${S}"]`);
  await closed();
  const skills = () => sql(`SELECT id, name FROM "WorkflowSkill" ORDER BY createdAt`);
  await until("Skill：保存成功", async () => skills().length === 1);
  await openNew();
  await page.shot("skills-reopened");
  check(same(await values(S), blank), "Skill：保存后再次新建是空表单");
  await fillSkill("取消的");
  await page.click("text=取消");
  await closed();
  await openNew();
  check(same(await values(S), blank), "Skill：取消后再次新建是空表单");
  await page.click("text=取消");
  await closed();
  const [{ id }] = skills();
  const editSkill = async () => {
    await page.click(`css=[data-workflow-skill="${id}"] button:has(.lucide-pencil)`);
    await opened(S);
  };
  await until("Skill：列表出现", () => page.exists(`css=[data-workflow-skill="${id}"]`));
  await editSkill();
  const saved = await values(S);
  check(saved.name === "第一个 Skill" && saved.url === "/tickets", "Skill：编辑时回填已保存的内容");
  await page.fill(field(S, "name"), "没保存的名称");
  await page.click("text=取消");
  await closed();
  await editSkill();
  check(same(await values(S), saved), "Skill：取消编辑后再打开，恢复成已保存的内容");

  fact("problems", problems);
  if (problems.length) throw new Error(`残留：${problems.join("；")}`);
}
