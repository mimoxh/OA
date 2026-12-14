// Journey: IM — admin opens 全员群 from the conversation list and sends a text message through the composer;
// sales, with the same group open, sees it arrive live.
// Proves: /messages list → group, UI send path (Enter in the Tiptap composer → server action), the Message row
// (side effect), realtime fan-out to another logged-in member (no reload), and persistence across reload.

/** Open a conversation the way a user does: /messages, then click its row in the conversation list. */
async function openFromList(p, conversationId, name) {
  await p.goto("/messages");
  const row = `css=[data-conv-row='${conversationId}'] a`;
  await p.waitFor(row);
  const label = await p.text(row);
  if (!label || !label.includes(name)) throw new Error(`conversation row ${conversationId} shows ${JSON.stringify(label)}, expected ${name}`);
  await p.shot("conversation-list");
  await p.click(row);
  await p.waitForUrl(new RegExp(`/messages/${conversationId}$`));
  await p.waitFor("css=.im-composer");
}

export default async function journey({ page, actor, login, sql, save, fact, assert }) {
  const group = sql(`SELECT id, lastSeq FROM "Conversation" WHERE type='GROUP' AND name='全员群'`)[0];
  assert(group, "seed has the 全员群 group conversation");
  const admin = sql(`SELECT id, name FROM "User" WHERE email='admin@demo.com'`)[0];
  const text = `verify-oa 冒烟 ${new Date().toISOString()}`;
  fact("conversationId", group.id);
  fact("messageText", text);

  // receiver first, so the message can only reach them through realtime
  const sales = await actor("sales", "sales@demo.com");
  await openFromList(sales, group.id, "全员群");
  await sales.shot("receiver-before");

  await login();
  await openFromList(page, group.id, "全员群");
  const before = sql(`SELECT COUNT(*) AS n, MAX(seq) AS maxSeq FROM "Message" WHERE conversationId=?`, [group.id])[0];
  save("db-before.json", before);
  await page.shot("sender-before");

  await page.click("css=.im-composer");
  await page.type(text);
  await page.shot("sender-typed");
  await page.press("Enter");

  // visible result for the sender
  await page.waitFor(`text~=${text}`, { timeout: 30_000 });
  await page.shot("sender-after-send");

  // side effect: exactly one new row, from admin, next seq
  const rows = sql(`SELECT id, seq, senderId, type, text, createdAt FROM "Message" WHERE conversationId=? AND text=?`, [group.id, text]);
  save("db-after.json", { rows, conversationLastSeq: sql(`SELECT lastSeq FROM "Conversation" WHERE id=?`, [group.id])[0] });
  assert(rows.length === 1, `one Message row with the sent text (got ${rows.length})`);
  assert(rows[0].senderId === admin.id, "message sender is admin@demo.com");
  assert(rows[0].type === "TEXT", `message type TEXT (got ${rows[0].type})`);
  assert(rows[0].seq === (before.maxSeq ?? 0) + 1, `seq advanced by one (${before.maxSeq} → ${rows[0].seq})`);
  fact("messageId", rows[0].id);
  fact("seq", rows[0].seq);

  // realtime: the receiver's open page shows it without navigation
  await sales.waitFor(`text~=${text}`, { timeout: 30_000 });
  await sales.shot("receiver-after-live");
  fact("receiverSawLive", true);

  // persistence: survives a reload for the sender
  await page.goto(`/messages/${group.id}`);
  await page.waitFor(`text~=${text}`, { timeout: 30_000 });
  await page.shot("sender-after-reload");
}
