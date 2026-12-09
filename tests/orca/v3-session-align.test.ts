import "./setup-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { mergeSessionEntries } from "@/lib/orca/commands";
import { alignTailWindow, contentFingerprint } from "@/lib/orca/v3/session-align";

describe("v3 session-align 纯函数", () => {
  it("contentFingerprint：sha256 32 位、CRLF 归一、trimEnd，且不含 seq", () => {
    const a = contentFingerprint("message", "user", "hello\r\nworld  \n");
    const b = contentFingerprint("message", "user", "hello\nworld");
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.notEqual(contentFingerprint("message", "assistant", "hello\nworld"), a);
  });

  it("suffix/prefix 最长重叠：appendFrom 为 overlap，stored empty 直接 append", () => {
    assert.deepEqual(alignTailWindow([], ["a", "b"]), {
      mode: "append",
      overlap: 0,
      appendFrom: 0,
      replaceStoredFrom: null,
      insertGap: false,
    });
    assert.deepEqual(alignTailWindow(["x", "a", "b"], ["a", "b", "c"]), {
      mode: "overlap",
      overlap: 2,
      appendFrom: 2,
      replaceStoredFrom: null,
      insertGap: false,
    });
  });

  it("incoming 已完整包含在 stored 内：contained 不写重复", () => {
    const out = alignTailWindow(["a", "b", "c", "x", "y", "z"], ["b", "c"]);
    assert.equal(out.mode, "contained");
    assert.equal(out.appendFrom, 2);
  });

  it("流式重写末尾 1 条：replace_tail 并给出 replaceStoredFrom", () => {
    const out = alignTailWindow(["a", "b", "old"], ["a", "b", "new"]);
    assert.deepEqual(out, { mode: "replace_tail", overlap: 2, appendFrom: 2, replaceStoredFrom: 2, insertGap: false });
  });

  it("完全无交集：gap；调用方插入一个缺口标记", () => {
    const out = alignTailWindow(["a", "b"], ["x", "y"]);
    assert.deepEqual(out, { mode: "gap", overlap: 0, appendFrom: 0, replaceStoredFrom: null, insertGap: true });
  });
});

describe("v3 mergeSessionEntries DB 对齐", () => {
  let hostId = "";
  before(async () => {
    const suffix = randomUUID().slice(0, 8);
    await db.orcaBridgeNode.create({
      data: { id: `n-align-${suffix}`, name: "Align", tokenHash: `hash-${suffix}`, tokenPrefix: `pref-${suffix}` },
    });
    const host = await db.orcaHost.create({
      data: {
        id: `h-align-${suffix}`,
        hostKey: `n-align-${suffix}:local`,
        nodeId: `n-align-${suffix}`,
        orcaHostId: "local",
        name: "Align",
      },
    });
    hostId = host.id;
  });

  async function newSession() {
    const id = `s-${randomUUID()}`;
    await db.orcaSession.create({
      data: { id, sessionKey: `${hostId}:${id}`, orcaSessionId: id, hostId, title: "align" },
    });
    return id;
  }

  const entry = (n: number, text = `消息 ${n}`) => ({
    seq: n,
    kind: "message" as const,
    role: (n % 2 ? "assistant" : "user") as "assistant" | "user",
    content: text,
  });

  it("600 条长会话经反复重叠的 100 条 tail windows 同步后：600 行、顺序精确、零重复", async () => {
    const sessionId = await newSession();
    for (let start = 0; start < 600; start += 50) {
      const end = Math.min(start + 100, 600);
      const window = Array.from({ length: end - start }, (_, i) => ({ ...entry(start + i), seq: i }));
      await mergeSessionEntries(db, sessionId, window, { isPartialTail: true });
    }
    const rows = await db.orcaSessionEntry.findMany({ where: { sessionId }, orderBy: { seq: "asc" } });
    assert.equal(rows.length, 600);
    for (let i = 0; i < 600; i++) {
      assert.equal(rows[i].seq, i);
      assert.equal(rows[i].content, `消息 ${i}`);
      assert.match(rows[i].contentHash ?? "", /^[0-9a-f]{32}$/);
    }
    assert.equal(new Set(rows.map((r) => `${r.seq}:${r.content}`)).size, 600);
  });

  it("流式重写最后一条：同 seq 原位替换且总数不变", async () => {
    const sessionId = await newSession();
    const first = Array.from({ length: 20 }, (_, i) => ({ ...entry(i, i === 19 ? "草稿中" : `消息 ${i}`), seq: i }));
    await mergeSessionEntries(db, sessionId, first, { isPartialTail: true });
    const rewrite = Array.from({ length: 10 }, (_, i) => ({ ...entry(10 + i, i === 9 ? "最终完整回答" : `消息 ${10 + i}`), seq: i }));
    await mergeSessionEntries(db, sessionId, rewrite, { isPartialTail: true });
    const rows = await db.orcaSessionEntry.findMany({ where: { sessionId }, orderBy: { seq: "asc" } });
    assert.equal(rows.length, 20);
    assert.equal(rows[19].content, "最终完整回答");
  });

  it(" disjoint tail window 恰好插入一个 gap；重发同一窗口不再新增", async () => {
    const sessionId = await newSession();
    await mergeSessionEntries(db, sessionId, Array.from({ length: 5 }, (_, i) => entry(i)), { isPartialTail: true });
    const disjoint = Array.from({ length: 3 }, (_, i) => ({ ...entry(i, `离线后窗口 ${i}`), seq: i }));
    await mergeSessionEntries(db, sessionId, disjoint, { isPartialTail: true });
    let rows = await db.orcaSessionEntry.findMany({ where: { sessionId }, orderBy: { seq: "asc" } });
    assert.equal(rows.filter((r) => r.kind === "gap").length, 1);
    assert.equal(rows.length, 9);
    assert.equal(rows[5].content, "中间有未同步的历史");

    await mergeSessionEntries(db, sessionId, disjoint, { isPartialTail: true });
    rows = await db.orcaSessionEntry.findMany({ where: { sessionId }, orderBy: { seq: "asc" } });
    assert.equal(rows.length, 9);
    assert.equal(rows.filter((r) => r.kind === "gap").length, 1);
  });

  it("kind=tool 单条工具调用逐行入库并保存 toolName/contentHash，不计入 messageCount", async () => {
    const sessionId = await newSession();
    await mergeSessionEntries(db, sessionId, [
      { seq: 0, kind: "message", role: "user", content: "查文件" },
      { seq: 1, kind: "tool", role: "assistant", content: "read_file", toolName: "read_file" },
    ]);
    const rows = await db.orcaSessionEntry.findMany({ where: { sessionId }, orderBy: { seq: "asc" } });
    assert.equal(rows[1].kind, "tool");
    assert.equal(rows[1].toolName, "read_file");
    assert.match(rows[1].contentHash ?? "", /^[0-9a-f]{32}$/);
    const session = await db.orcaSession.findUniqueOrThrow({ where: { id: sessionId } });
    assert.equal(session.messageCount, 1);
  });
});
