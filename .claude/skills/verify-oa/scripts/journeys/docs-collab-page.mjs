// Journey: 云文档 — admin creates a page in 公司知识库, writes a title and body; ceo@demo.com, viewing the same page,
// sees the body arrive live; the collab server persists it to the Document row.
// Proves: space → 新建 → 新建页面 (Document row), title save, Tiptap+Yjs editing through Hocuspocus (collab port),
// live co-viewing, and persistence (Document.text / ydoc) without anyone pressing save.
import { setTimeout as sleep } from "node:timers/promises";

export default async function journey({ page, actor, login, sql, save, fact, assert, ports }) {
  const space = sql(`SELECT id FROM "Space" WHERE name='公司知识库'`)[0];
  assert(space, "seed has the 公司知识库 space");
  const title = `verify-oa 文档 ${new Date().toISOString().slice(0, 19)}`;
  const body = `verify-oa 协同正文 ${Date.now()}`;
  fact("title", title);
  fact("body", body);

  await login();
  await page.goto("/docs");
  await page.click("text=📚 公司知识库");
  await page.waitForUrl(/\/docs\?space=/);
  await page.shot("space-home");
  await page.click("aria=新建");
  await page.click("text=新建页面");
  await page.waitForUrl(/\/docs\/c[a-z0-9]{20,}$/);
  const docId = (await page.url()).split("/docs/")[1];
  fact("documentId", docId);
  const created = sql(`SELECT id, spaceId, kind, createdById FROM "Document" WHERE id=?`, [docId]);
  assert(created.length === 1 && created[0].spaceId === space.id && created[0].kind === "page", "Document row created in 公司知识库 as a page");

  await page.click("css=textarea.doc-title");
  await page.type(title);
  await page.press("Enter"); // Enter in the title moves focus into the body editor
  await page.waitFor("css=.ProseMirror[contenteditable=true]");
  await page.click("css=.ProseMirror[contenteditable=true]");
  await page.type(body);
  await page.shot("author-typed");

  // co-viewer opens the same page and must see the body (served via Yjs/Hocuspocus, not a page reload of saved HTML)
  const viewer = await actor("ceo", "ceo@demo.com");
  await viewer.goto(`/docs/${docId}`);
  await viewer.waitForText(body, { timeout: 30_000 });
  await viewer.shot("viewer-sees-body");
  const health = await (await fetch(`http://127.0.0.1:${ports.collab}/health`)).json();
  fact("collabHealthWhileOpen", health);
  assert(health.connections >= 2, `collab server has both editors connected (connections=${health.connections})`);

  // live edit: viewer sees a second line without reloading
  const live = `verify-oa 实时追加 ${Date.now()}`;
  await page.press("Enter");
  await page.type(live);
  await viewer.waitForText(live, { timeout: 30_000 });
  await viewer.shot("viewer-sees-live-append");

  // persistence: collab onStoreDocument (debounce 1.5s, max 8s) writes text/ydoc
  let row;
  for (let i = 0; i < 60; i++) {
    row = sql(`SELECT title, text, length(ydoc) AS ydocBytes, updatedAt FROM "Document" WHERE id=?`, [docId])[0];
    if (row.title === title && row.text.includes(body) && row.text.includes(live)) break;
    await sleep(500);
  }
  save("db-document.json", row);
  assert(row.title === title, `Document.title saved (got ${JSON.stringify(row.title)})`);
  assert(row.text.includes(body) && row.text.includes(live), "Document.text contains both typed lines");
  assert(row.ydocBytes > 0, "Yjs state persisted");

  await page.goto(`/docs/${docId}`);
  await page.waitForText(live);
  await page.shot("author-after-reload");
}
