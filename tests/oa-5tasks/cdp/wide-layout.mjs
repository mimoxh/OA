// Seam 3（PRJ001-30 / 24）五种视口量真实布局：页面居中、不横向溢出、宽屏用满 1600px、看板右侧不留白，以及三处存量溢出清零。
import assert from "node:assert/strict";
import { DESKTOP_WIDTHS, recorder, resize, settle, signIn, visible, WIDTHS } from "./steps.mjs";

const PAGE_WIDTH = 1120;
const WIDE_WIDTH = 1600;
const TIMEOUT = { timeout: 8000 };

/**
 * 页面容器在主内容列（侧栏右边那一列）里的位置。外层滚动区横向是 overflow-x: hidden，溢出的内容会被裁掉而不出滚动条，
 * 所以量滚动区的 scrollWidth，不看整页有没有滚动条。
 */
const MEASURE = `(() => {
  const root = [...document.querySelectorAll(".mx-auto.w-full")].find((e) => e.checkVisibility());
  if (!root) return null;
  let area = root.parentElement;
  while (area.parentElement && !/auto|scroll/.test(getComputedStyle(area).overflowY)) area = area.parentElement;
  const column = root.parentElement.getBoundingClientRect(), r = root.getBoundingClientRect();
  const doc = document.documentElement;
  return {
    width: r.width,
    room: column.width,
    left: r.left - column.left,
    right: column.right - r.right,
    clipped: Math.max(area.scrollWidth - area.clientWidth, doc.scrollWidth - doc.clientWidth),
  };
})()`;

/** 图标后面直接跟文字的地方，图标和文字不在同一行的 */
const STACKED_ICONS = `${visible("svg")}.flatMap((svg) => {
  const text = [...svg.parentElement.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
  if (!text) return [];
  const range = document.createRange();
  range.selectNodeContents(text);
  const t = range.getBoundingClientRect(), s = svg.getBoundingClientRect();
  return Math.abs((t.top + t.bottom) / 2 - (s.top + s.bottom) / 2) > s.height / 2 ? [text.textContent.trim()] : [];
})`;
const ICON_LABELS = `${visible("svg")}.filter((svg) => [...svg.parentElement.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())).length`;

export default async function journey(ctx) {
  const { page, sql, save, fact } = ctx;
  const { step, finish } = recorder(ctx);
  const [project] = sql(`SELECT id FROM "Project" WHERE code = 'PRJ0001'`);
  const [customer] = sql(`SELECT id FROM "Customer" ORDER BY code LIMIT 1`);
  const measured = {};

  /** 在每种宽度下打开同一页，收集 look 发现的问题 */
  const sweep = async (path, widths, look) => {
    const problems = [];
    for (const width of widths) {
      await resize(page, width);
      await page.goto(path);
      problems.push(...(await look(width)).map((p) => `${width}px ${p}`));
    }
    assert.deepEqual(problems, [], path);
  };

  await signIn(ctx, "admin@demo.com");

  const pages = [["/inbox", PAGE_WIDTH], ["/work", WIDE_WIDTH], ["/studio", WIDE_WIDTH], ["/crm", WIDE_WIDTH], ["/crm/opportunities", WIDE_WIDTH], ["/pms", WIDE_WIDTH], [`/pms/projects/${project.id}`, WIDE_WIDTH]];
  for (const [path, limit] of pages) {
    await step(`${path.replace(project.id, "<项目>")}：居中、不横向溢出，最宽 ${limit}px`, () =>
      sweep(path, WIDTHS, async (width) => {
        const m = await settle(page, MEASURE);
        (measured[path] ??= {})[width] = m;
        return [
          ...(m.clipped > 0 ? [`有 ${m.clipped}px 内容超出页面`] : []),
          ...(Math.abs(m.left - m.right) > 1 ? [`左边 ${m.left}px、右边 ${m.right}px，没有居中`] : []),
          ...(Math.abs(m.width - Math.min(m.room, limit)) > 1 ? [`宽 ${m.width}px，应为 ${Math.min(m.room, limit)}px`] : []),
        ];
      }),
    );
  }
  save("page-widths.json", measured);

  await step("状态看板：放得下时四列铺满到右边缘，放不下时在看板里横向滚动，列宽都不小于 288px", () =>
    sweep(`/pms/projects/${project.id}`, DESKTOP_WIDTHS, async () => {
      await page.click(`css=[data-view-tab="preset_board"]`, TIMEOUT);
      // 切换后先用旧数据分组，等服务端的分组结果回来再量
      await page.waitForIdle();
      const board = await settle(
        page,
        `(() => {
          const columns = [...document.querySelectorAll("[data-board-col]")];
          if (columns.length < 4 || !document.querySelector("[data-board-card]")) return null;
          const box = columns[0].parentElement, b = box.getBoundingClientRect();
          const rects = columns.map((c) => c.getBoundingClientRect());
          return { narrowest: Math.min(...rects.map((r) => r.width)), blank: b.right - Math.max(...rects.map((r) => r.right)), scrolls: box.scrollWidth > box.clientWidth };
        })()`,
      );
      assert.ok(board, "看板没有显示出来");
      return [...(board.narrowest < 287.5 ? [`最窄的列只有 ${board.narrowest}px`] : []), ...(!board.scrolls && board.blank > 2 ? [`右侧空了 ${board.blank}px`] : [])];
    }),
  );

  await step("表格视图铺满页面内容区", () =>
    sweep(`/pms/projects/${project.id}`, DESKTOP_WIDTHS, async () => {
      const blank = await settle(
        page,
        `(() => { const t = document.querySelector("[data-project-task-table] table"); return t && { px: document.querySelector("[data-project-task-table]").getBoundingClientRect().right - t.parentElement.getBoundingClientRect().right }; })()`,
      );
      return blank.px > 2 ? [`表格右侧空了 ${blank.px}px`] : [];
    }),
  );

  await step("项目图标完整地待在标题旁的图标框里", () =>
    sweep(`/pms/projects/${project.id}`, WIDTHS, async () => {
      const over = await settle(
        page,
        `(() => {
          const frame = [...document.querySelectorAll("h1")].find((e) => e.checkVisibility())?.previousElementSibling;
          if (!frame) return null;
          const f = frame.getBoundingClientRect();
          return [...frame.querySelectorAll("*")].map((e) => e.getBoundingClientRect()).map((r) => Math.max(f.top - r.top, r.bottom - f.bottom, f.left - r.left, r.right - f.right)).concat(0).reduce((a, b) => Math.max(a, b));
        })()`,
      );
      return over > 0.5 ? [`图标超出图标框 ${over}px`] : [];
    }),
  );

  await step("CRM 概览：进行中商机到千万级时，五张卡片的金额都看得全、不出卡片", async () => {
    const total = () => sql(`SELECT SUM(amount) AS total FROM "Opportunity" WHERE stage NOT IN ('WON', 'LOST')`)[0].total;
    if (total() < 10_000_000) {
      await resize(page, 1440);
      await page.goto(`/crm/customers/${customer.id}?tab=opportunities`);
      await page.click("text=新建商机", TIMEOUT);
      await page.fill("label=商机名称", "集团整体采购");
      await page.fill("label=预计金额（元）", "12345678.9");
      await page.click("text=创建商机", TIMEOUT);
      await page.waitForUrl(/\/crm\/opportunities\//);
    }
    const full = total().toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    await sweep("/crm", WIDTHS, async () => {
      const cards = await settle(
        page,
        `(() => {
          const labels = ["客户总数", "本月新增客户", "进行中商机金额", "本季度赢单金额", "赢率"];
          const cards = labels.map((label) => {
            let card = ${visible("span, div")}.find((e) => e.textContent.trim() === label && !e.children.length);
            while (card && !(parseFloat(getComputedStyle(card).borderTopWidth) > 0 && getComputedStyle(card).borderTopStyle !== "none")) card = card.parentElement;
            if (!card) return null;
            const box = card.getBoundingClientRect(), pad = parseFloat(getComputedStyle(card).paddingRight);
            const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
            let right = 0;
            for (let n; (n = walker.nextNode()); ) { const r = document.createRange(); r.selectNodeContents(n); right = Math.max(right, r.getBoundingClientRect().right); }
            const cut = [...card.querySelectorAll("*")].some((e) => getComputedStyle(e).overflowX !== "visible" && e.scrollWidth > e.clientWidth);
            return { label, over: right - (box.right - pad), cut, text: card.textContent, titles: [card, ...card.querySelectorAll("[title]")].map((e) => e.title).join(" ") + (card.closest("[title]")?.title ?? "") };
          });
          return cards.every(Boolean) && cards;
        })()`,
      );
      assert.ok(cards, "五张统计卡片都在");
      const amount = cards.find((c) => c.label === "进行中商机金额");
      return [
        ...cards.filter((c) => c.over > 0.5).map((c) => `「${c.label}」超出卡片内边距 ${c.over.toFixed(1)}px`),
        ...cards.filter((c) => c.cut).map((c) => `「${c.label}」被截断`),
        ...(amount.text.includes(full) || amount.titles.includes(full) ? [] : [`看不到完整金额 ${full}`]),
      ];
    });
  });

  await step("图标加文字的标签：角色、机器人详情、通讯录、AI 模型服务页面里，图标和文字都在同一行", async () => {
    await resize(page, 1440);
    await page.goto("/settings/bots?kind=webhook&new=webhook");
    await page.fill("label=名称", "巡检机器人");
    await page.fill("label=Outbound URL", "https://example.com/hook");
    await page.click("text=创建", TIMEOUT);
    await page.waitForText("「巡检机器人」的回调凭据", TIMEOUT);
    await page.goto("/settings/ai?tab=providers&new=provider");
    await page.fill("label=名称", "测试模型服务");
    await page.fill("label=服务地址", "https://api.example.com/v1");
    await page.fill("label=默认对话模型", "demo-model");
    await page.click("text=保存", TIMEOUT);
    await page.waitForText("已添加「测试模型服务」", TIMEOUT);
    const [bot] = sql(`SELECT botUserId FROM "WebhookConnector" ORDER BY createdAt DESC LIMIT 1`);
    const seen = {};
    const problems = [];
    for (const path of ["/settings/roles", `/settings/bots?bot=${bot.botUserId}&tab=run`, "/contacts", "/settings/ai?tab=providers"]) {
      await page.goto(path);
      seen[path] = await settle(page, ICON_LABELS);
      problems.push(...(await page.eval(STACKED_ICONS)).map((text) => `${path}「${text}」`));
      await page.shot(`labels${path.split("?")[0].replaceAll("/", "-")}`);
    }
    fact("iconLabels", seen);
    assert.deepEqual([...new Set(problems)], []);
  });

  finish();
}
