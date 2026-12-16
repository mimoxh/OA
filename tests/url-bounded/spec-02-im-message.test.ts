// URL 解析加上限 #02「IM 消息：@提及计入 5000 字上限，链接识别跳过超长地址」（.scratch/url-hardening/issues/02-im-message-length.md）：
// 服务端按输入框的算法计字数（@提及记为「@名字」，硬换行和段落之间记为换行），超过 5000 字拒绝；
// 链接识别跳过超过 2048 字符的地址，用共用的有上限解析。发消息、编辑消息走真实的 Server Action（tests/orca/v5-harness.ts）。
import "../orca/setup-db";
import { createGroupAs, createUser, messageDoc, runActionAs, sendImMessage, type V5User } from "../orca/v5-harness";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { editMessageAction } from "@/app/(app)/messages/actions";
import { extractLinks } from "@/lib/im/content";
import { assertLinearTime } from "../linear-time";
import { assertParserNeverSawLongHost, LONG_HOST, urlInputsDuring } from "./support";

const TODO = "#02 IM 消息：@提及计入 5000 字上限，链接识别跳过超长地址";
const TOO_LONG = "消息不能超过 5000 字";

let sender: V5User;
let member: V5User;
let conversationId = "";

const text = (t: string) => ({ type: "text", text: t });
const mention = (id: string, label: string) => ({ type: "mention", attrs: { id, label } });
/** 每个参数是一段里按顺序排列的节点 */
const doc = (...paragraphs: unknown[][]) => ({ type: "doc", content: paragraphs.map((content) => ({ type: "paragraph", content })) });

/** 正文 4990 字 + 一个 20 字名字的 @提及：输入框计为 1 + 20 + 1 + 4990 = 5012 字 */
const overByMention = () => doc([mention(member.id, "成".repeat(20)), text(` ${"字".repeat(4990)}`)]);

before(async () => {
  sender = await createUser("URL 上限发送人");
  member = await createUser("URL 上限群成员");
  const group = await createGroupAs(sender, "URL 上限验收群", [member]);
  assert.ok(group.ok, group.ok ? "" : group.error);
  conversationId = group.data.conversationId;
});

describe("#02 发消息的字数（今天就成立的部分）", () => {
  it("普通消息和普通长度的 @提及照常发送", async () => {
    const res = await sendImMessage(sender, conversationId, messageDoc("你好", [{ id: member.id, label: member.name }]));
    assert.ok(res.ok, res.ok ? "" : res.error);
  });

  it("正文加 @提及合计恰好 5000 字照常发送", async () => {
    const res = await sendImMessage(sender, conversationId, doc([mention(member.id, "张三"), text(` ${"字".repeat(4996)}`)]));
    assert.ok(res.ok, res.ok ? "" : res.error);
  });
});

describe("#02 发消息的字数按输入框的算法计算", () => {
  it("正文加 @提及合计超过 5000 字时被拒绝", { todo: TODO }, async () => {
    const res = await sendImMessage(sender, conversationId, overByMention());
    assert.equal(res.ok, false, "应拒绝发送");
    assert.equal(res.ok ? "" : res.error, TOO_LONG);
  });

  it("两段正文加中间的换行超过 5000 字时被拒绝", { todo: TODO }, async () => {
    const res = await sendImMessage(sender, conversationId, doc([text("字".repeat(2500))], [text("字".repeat(2500))]));
    assert.equal(res.ok, false, "应拒绝发送");
    assert.equal(res.ok ? "" : res.error, TOO_LONG);
  });

  it("超长的 @提及名字紧跟在链接后面时被拒绝，URL 解析器拿不到超长主机名", { todo: TODO }, async () => {
    let result = undefined as Awaited<ReturnType<typeof sendImMessage>> | undefined;
    const inputs = await urlInputsDuring(async () => {
      result = await sendImMessage(sender, conversationId, doc([text("看 http://x"), mention(member.id, "例.".repeat(20000))]));
    });
    assert.equal(result?.ok, false, "应拒绝发送");
    assert.equal(result && !result.ok ? result.error : "", TOO_LONG);
    assertParserNeverSawLongHost(inputs, "发消息");
  });

  it("编辑消息用同样的计数", { todo: TODO }, async () => {
    const sent = await sendImMessage(sender, conversationId, messageDoc("待编辑"));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const edited = await runActionAs(sender, () => editMessageAction({ messageId: sent.data.id, content: overByMention() }));
    assert.equal(edited.ok, false, "应拒绝编辑");
    assert.equal(edited.ok ? "" : edited.error, TOO_LONG);
  });
});

describe("#02 链接识别", () => {
  it("正常的站内链接照常识别（今天就成立）", () => {
    assert.deepEqual(extractLinks("https://oa.example.com/pms/tasks/t2"), [{ type: "task", id: "t2" }]);
  });

  it("超过 2048 字符的地址被跳过", { todo: TODO }, () => {
    assert.deepEqual(extractLinks(`https://oa.example.com/pms/tasks/t1?x=${"a".repeat(2100)}`), []);
  });

  it("地址的主机超长时，URL 解析器拿不到它", { todo: TODO }, async () => {
    const inputs = await urlInputsDuring(() => extractLinks(`看 http://x@${LONG_HOST}/pms/tasks/t1`));
    assertParserNeverSawLongHost(inputs, "extractLinks");
  });

  it("主机超长的地址，CPU 时间随长度线性增长（AI、Hermes、Orca 群消息也直接调用）", { todo: TODO }, async () => {
    await assertLinearTime("extractLinks：超长主机名", (s) => extractLinks(s), (n) => `看 http://x@${"例.".repeat(n)}com/pms/tasks/t1`, 8000, 1000);
  });
});
