// URL 解析加上限 #04「桥节点回报：请求体上限 1 MiB，PR 链接最长 500 字符」（.scratch/url-hardening/issues/04-bridge-receipts.md）：
// complete、progress、fail、claim 四个接口的请求体超过 1 MiB 返回 413 payload_too_large；开发完成回报里的 PR 链接超过 500 字符视为没有；
// 外链净化走有上限的解析，库里已有的超长 PR 链接查看时不显示。假 Bridge 调真实路由（tests/orca/v5-harness.ts）。
import "../orca/setup-db";
import {
  addBotMember,
  approvePlan,
  callRoute,
  createUser,
  deliverDevelop,
  deliverPlan,
  DEVELOP_RECEIPT,
  enableOrcaAndPms,
  mustCreateTask,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  taskRunOf,
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "../orca/v5-harness";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { safeExternalWebUrl } from "@/lib/orca/remotes";
import { POST as bridgeClaimRoute } from "@/app/api/orca/bridge/commands/claim/route";
import { assertParserNeverSawLongHost, LONG_HOST, urlInputsDuring } from "./support";

const TODO = "#04 桥节点回报：请求体上限 1 MiB，PR 链接最长 500 字符";
/** 超过 1 MiB（1 048 576 字节）的填充 */
const OVERSIZE = "x".repeat(1_100_000);
const LONG_PR_URL = `https://github.com/mimoxh/OA/pull/12?x=${"a".repeat(600)}`;
const STORED_LONG_HOST_PR_URL = `https://${LONG_HOST}/pull/1`;

let owner: V5User;
let node: OwnerNode;
let bot: OwnerBot;
let projectId = "";
/** 备用节点：没有任何指令，领取不会影响别的用例 */
let spareNode: OwnerNode;
let normalTaskId = "";
let longPrTaskId = "";
let storedLongHostTaskId = "";

/** 建一个指派给 Bot 的任务，走完规划与拍板，停在开发指令 */
async function taskAtDevelop(title: string): Promise<string> {
  const created = await mustCreateTask(owner, projectId, { title, assigneeId: bot.virtualUserId });
  assert.equal(created.takeover[0]?.status, "dispatched", "任务应被 Bot 接手");
  await deliverPlan(node, created.id);
  await approvePlan(owner, created.id);
  return created.id;
}

/** 任务 Orca 面板（真实路由）显示的 PR 链接 */
async function shownPrUrl(taskId: string): Promise<string | null | undefined> {
  const res = await taskRunOf(owner, taskId);
  assert.equal(res.status, 200, res.text);
  return (res.body as { run: { prUrl?: string | null } | null }).run?.prUrl;
}

before(async () => {
  await enableOrcaAndPms();
  owner = await createUser("回报验收所有者");
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  const project = await seedProject(owner, []);
  await seedProjectBinding(project, node);
  const added = await addBotMember(owner, project.id, bot.id);
  assert.equal(added.status, 200, added.text);
  projectId = project.id;
  spareNode = await registerOwnerNode(await createUser("备用节点所有者"));

  // 正常回报
  normalTaskId = await taskAtDevelop("正常 PR 回报");
  await deliverDevelop(node, normalTaskId);

  // 回报的 PR 链接超过 500 字符
  longPrTaskId = await taskAtDevelop("超长 PR 链接回报");
  const cmd = await node.bridge.nextTaskCommand(longPrTaskId, "task.develop_approved");
  const progress = await node.bridge.progress(cmd.id, { phaseStatus: "DEVELOPING", statusText: "Worker 开发中" });
  assert.equal(progress.status, 200, progress.text);
  const done = await node.bridge.complete(cmd.id, { ...DEVELOP_RECEIPT, prUrl: LONG_PR_URL });
  assert.equal(done.status, 200, done.text);

  // 库里已经存着主机超长的 PR 链接（修复之前写进去的数据）
  storedLongHostTaskId = await taskAtDevelop("库里已有的超长 PR 链接");
  await deliverDevelop(node, storedLongHostTaskId);
  const updated = await db.taskOrcaRun.updateMany({ where: { taskId: storedLongHostTaskId }, data: { prUrl: STORED_LONG_HOST_PR_URL } });
  assert.equal(updated.count, 1, "应改到这个任务的运行记录");
});

describe("#04 PR 链接", () => {
  it("正常的开发完成回报照常保存，面板显示 PR 链接（今天就成立）", async () => {
    assert.equal(await shownPrUrl(normalTaskId), DEVELOP_RECEIPT.prUrl);
  });

  it("前提：safeExternalWebUrl 今天接受这两种超长链接（今天就成立）", () => {
    assert.notEqual(safeExternalWebUrl(LONG_PR_URL), null);
    assert.notEqual(safeExternalWebUrl(STORED_LONG_HOST_PR_URL), null);
  });

  it("回报的 PR 链接超过 500 字符时视为没有，面板不显示", { todo: TODO }, async () => {
    assert.equal(await shownPrUrl(longPrTaskId), null);
  });

  it("库里已有的超长主机名 PR 链接，面板不显示", { todo: TODO }, async () => {
    assert.equal(await shownPrUrl(storedLongHostTaskId), null);
  });

  it("外链净化遇到超长主机名返回 null，URL 解析器拿不到它", { todo: TODO }, async () => {
    let cleaned = "未调用" as string | null;
    const inputs = await urlInputsDuring(() => {
      cleaned = safeExternalWebUrl(STORED_LONG_HOST_PR_URL);
    });
    assert.equal(cleaned, null);
    assertParserNeverSawLongHost(inputs, "safeExternalWebUrl");
  });
});

describe("#04 请求体上限", () => {
  for (const route of ["complete", "progress", "fail"] as const) {
    it(`${route}：请求体超过 1 MiB 返回 413 payload_too_large`, { todo: TODO }, async () => {
      const res = await spareNode.bridge[route]("cmd-url-bounded-oversize", { pad: OVERSIZE });
      assert.equal(res.status, 413, res.text.slice(0, 200));
      assert.equal((res.body as { code?: string } | null)?.code, "payload_too_large");
    });
  }

  it("claim：请求体超过 1 MiB 返回 413 payload_too_large", { todo: TODO }, async () => {
    const res = await callRoute<{ code?: string }>(null, bridgeClaimRoute, {
      url: "/api/orca/bridge/commands/claim",
      body: {
        protocolVersion: 3,
        installationId: spareNode.installationId,
        runtimeId: `runtime-${spareNode.installationId}`,
        bridgeVersion: spareNode.bridge.bridgeVersion,
        limit: 20,
        pad: OVERSIZE,
      },
      headers: { Authorization: `Bearer ${spareNode.bridge.token}` },
    });
    assert.equal(res.status, 413, res.text.slice(0, 200));
    assert.equal(res.body?.code, "payload_too_large");
  });
});
