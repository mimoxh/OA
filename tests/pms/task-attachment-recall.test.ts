// 聊天消息撤回后任务附件的界面表现（#19）：接口行为在 tests/oa-5tasks/seam-1-*，这里看任务页和预览窗口给人的说明。
import "./setup-db";
import { loadCurrentUser, renderPage } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import TaskPage from "@/app/(app)/pms/tasks/[id]/page";
import { HttpError, httpFailure } from "@/components/file-preview/use-file-bytes";
import { db } from "@/lib/db";
import { createGroup, recallMessage } from "@/lib/im/service";
import * as pms from "@/lib/pms/service";
import { attachImFilesToTask } from "@/lib/pms/task-attachments";
import { PDF, PNG, sendChatFile, startRealtimeSink, tempStorage } from "../oa-5tasks/files";
import { all, byAttr, textOf } from "../oa-5tasks/support";

const storage = tempStorage();
const ids: Record<string, string> = {};
let stopRealtime: () => Promise<void>;

before(async () => {
  stopRealtime = await startRealtimeSink();
  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["pms:view"]), permVersion: 2, dataScopes: JSON.stringify({ pms: "SELF" }) } });
  for (const [key, name] of Object.entries({ alice: "张明", dave: "赵强" })) {
    ids[key] = (await db.user.create({ data: { email: `${key}@recall.test`, name, passwordHash: "x", roleId: role.id } })).id;
  }
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "需求沟通", [ids.dave]))).id;
});

after(async () => {
  await db.$disconnect();
  await stopRealtime();
  storage.cleanup();
});

describe("撤回后的说明", () => {
  it("任务页的附件区说明原消息已撤回：没有原文件名，也没有预览、下载入口；没撤回的照常显示", async () => {
    const alice = (await loadCurrentUser(ids.alice))!;
    const task = await pms.createTask(db, alice, null, { title: "看附件" });
    const recalled = await sendChatFile(ids.group, ids.dave, "裁员名单.png", PNG);
    const kept = await sendChatFile(ids.group, ids.dave, "会议纪要.pdf", PDF);
    const [gone] = await attachImFilesToTask(db, alice, task.id, [recalled, kept]);
    await recallMessage(db, recalled.messageId, ids.dave);

    const page = await renderPage(ids.alice, TaskPage, { pathname: `/pms/tasks/${task.id}`, params: { id: task.id } });
    const [section] = byAttr(page, "data-task-attachments");
    const [item] = byAttr(section, "data-task-attachment-id", gone.id);
    assert.match(textOf(item), /原消息已撤回/);
    assert.deepEqual(all(item, (e) => e.tag === "a" && !e.attrs.href?.startsWith("/messages/")).map((e) => e.attrs.href), []);
    assert.ok(all(item, (e) => e.attrs["aria-label"] === "在线预览").length === 0);
    assert.ok(!textOf(section).includes("裁员名单"));
    assert.ok(textOf(section).includes("会议纪要.pdf"));
  });

  it("页面还开着时点开刚撤回的文件：预览窗口说明已撤回，不叫人重试或下载", () => {
    const { title, detail } = httpFailure(new HttpError(410));
    assert.match(title + detail, /撤回/);
    assert.doesNotMatch(detail, /重试|下载/);
  });
});
