// T11 真实浏览器走查之二：/messages、/contacts、/docs 的面板各记各的宽度、双击复位；消息区与输入框占满整宽。
import assert from "node:assert/strict";
import { recorder, settle, signIn, visible } from "../../oa-5tasks/cdp/steps.mjs";
import { dragPanel, first, noOverflow, panelWidth, rect, resetPanel, viewport } from "./t11-shared.mjs";

export default async function journey(ctx) {
  const { page, sql, fact } = ctx;
  const { step, finish } = recorder(ctx);
  await viewport(page, 1440);
  await signIn(ctx, "pm@demo.com");

  const PAGES = [
    ["/messages", 90],
    ["/contacts", 60],
    ["/docs", 40],
  ];
  const widths = {};
  await step("三个页面分别拖宽：各自变宽，重新打开后各自保持", async () => {
    for (const [url, dx] of PAGES) {
      await page.goto(url);
      await settle(page, `!!${first("[data-panel-resize]")}`);
      const before = await panelWidth(page);
      const after = await dragPanel(page, dx);
      assert.ok(Math.abs(after - before - dx) <= 2, `${url}：${before} → ${after}，应加 ${dx}`);
      widths[url] = { before, after };
      await page.shot(`panel-dragged${url.replace("/", "-")}`);
    }
    fact("panelWidths", widths);
    for (const [url] of PAGES) {
      await page.goto(url);
      assert.ok(await settle(page, `(() => { const h = ${first("[data-panel-resize]")}; return h && Math.round(document.getElementById(h.getAttribute("aria-controls")).getBoundingClientRect().width) === ${widths[url].after}; })()`), `${url} 重新打开后应保持 ${widths[url].after}`);
    }
  });
  await step("双击分隔条恢复默认，只影响当前页面", async () => {
    await page.goto("/docs");
    await settle(page, `!!${first("[data-panel-resize]")}`);
    assert.equal(await resetPanel(page), widths["/docs"].before);
    await page.goto("/contacts");
    await settle(page, `!!${first("[data-panel-resize]")}`);
    assert.equal(await panelWidth(page), widths["/contacts"].after);
    assert.equal(await resetPanel(page), widths["/contacts"].before);
    await page.shot("panel-reset-contacts");
  });
  await step("390：没有分隔条，列表占满整屏", async () => {
    await viewport(page, 390);
    for (const [url] of PAGES) {
      await page.goto(url);
      assert.equal(await page.eval(`${visible("[data-panel-resize]")}.length`), 0, `${url} 手机上不应有分隔条`);
      await noOverflow(page, `390 ${url}`);
    }
  });

  const [chat] = sql(
    `SELECT c.id FROM "Conversation" c JOIN "Message" m ON m.conversationId = c.id JOIN "ConversationMember" cm ON cm.conversationId = c.id JOIN "User" u ON u.id = cm.userId
     WHERE c.type = 'GROUP' AND u.email = 'pm@demo.com' GROUP BY c.id ORDER BY count(DISTINCT m.id) DESC LIMIT 1`,
  );
  const long = `宽屏长消息 ${Date.now()}：` + "这段话用来看长文本在宽屏上能用到多少宽度，短消息仍然只占内容本身那么宽。".repeat(5);
  await step("发一条长消息", async () => {
    await viewport(page, 1440);
    await page.goto(`/messages/${chat.id}`);
    await settle(page, `!!${first(".im-composer")}`);
    await page.click("css=.im-composer");
    await page.type(long);
    await page.press("Enter");
    assert.ok(await settle(page, `${visible("[data-msg-bubble]")}.some((e) => e.innerText.includes(${JSON.stringify(long.slice(0, 20))}))`), "消息应发出");
  });
  for (const w of [1440, 1920, 2560, 390]) {
    await step(`${w} 消息：消息区与输入框占满聊天列，两侧留白一致`, async () => {
      await viewport(page, w);
      await page.goto(`/messages/${chat.id}`);
      await settle(page, `${visible("[data-msg-bubble]")}.length > 0`);
      await page.shot(`messages-${w}`);
      await noOverflow(page, `消息 ${w}`);
      const composer = await rect(page, `${first(".im-composer")}.closest(".shrink-0.border-t")`);
      const editor = await rect(page, first(".im-composer"));
      const row = await rect(page, `(${visible("[data-seq]")}.at(-1) ?? null)`);
      const bubble = await rect(page, `(${visible("[data-msg-bubble]")}.find((e) => e.innerText.includes(${JSON.stringify(long.slice(0, 20))})) ?? null)`);
      fact(`messages-${w}`, { composer: composer.w, editor: editor.w, row: row.w, bubble: bubble.w });
      assert.ok(Math.abs(composer.w - row.w) <= 20, `消息区 ${row.w} 与输入栏 ${composer.w} 应同宽`);
      assert.ok(editor.x - composer.x <= 36 && composer.right - editor.right <= 36, "输入框应占满整列");
      if (w >= 768) assert.ok(bubble.w > 560 && bubble.w <= 761, `长消息气泡宽 ${bubble.w}`);
    });
  }
  await step("1440 消息：把会话列表拖到最宽，消息区与输入框仍完整", async () => {
    await viewport(page, 1440);
    await page.goto(`/messages/${chat.id}`);
    await dragPanel(page, 400);
    await noOverflow(page, "列表最宽");
    await page.shot("messages-1440-list-widest");
    await resetPanel(page);
  });
  finish();
}
