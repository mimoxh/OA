// 桥节点回报的上限（URL 解析加上限 #04 的内部用例）：请求体恰好 1 MiB 照常处理、claim 的空请求体照旧允许、PR 链接恰好 500 字符照常保存。
import "./setup-db";
import {
  addBotMember,
  approvePlan,
  createUser,
  deliverPlan,
  DEVELOP_RECEIPT,
  enableOrcaAndPms,
  mustCreateTask,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  taskRunOf,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { POST as bridgeClaimRoute } from "@/app/api/orca/bridge/commands/claim/route";

const MIB = 1024 * 1024;
let owner: V5User;
let node: OwnerNode;
let projectId = "";

before(async () => {
  await enableOrcaAndPms();
  owner = await createUser("回报上限内部用例所有者");
  node = await registerOwnerNode(owner);
  const project = await seedProject(owner, []);
  await seedProjectBinding(project, node);
  const added = await addBotMember(owner, project.id, node.bots.mimo.id);
  assert.equal(added.status, 200, added.text);
  projectId = project.id;
});

describe("请求体上限的边界", () => {
  it("恰好 1 MiB 的请求体照常交给业务处理（未知指令回 404，不是 413）", async () => {
    const skeleton = JSON.stringify({ pad: "" });
    const res = await node.bridge.fail("cmd-url-bounded-at-limit", { pad: "x".repeat(MIB - skeleton.length) });
    assert.notEqual(res.status, 413, res.text.slice(0, 200));
    assert.equal(res.status, 404, res.text.slice(0, 200));
  });

  it("claim 的空请求体照旧允许", async () => {
    const req = new NextRequest("http://127.0.0.1/api/orca/bridge/commands/claim", { method: "POST", headers: { Authorization: `Bearer ${node.bridge.token}` } });
    const res = await bridgeClaimRoute(req);
    assert.equal(res.status, 200, await res.text());
  });
});

describe("PR 链接的长度上限", () => {
  it("恰好 500 字符的 PR 链接照常保存并显示", async () => {
    const head = "https://github.com/mimoxh/OA/pull/12?x=";
    const prUrl = `${head}${"a".repeat(500 - head.length)}`;
    const created = await mustCreateTask(owner, projectId, { title: "500 字 PR 链接", assigneeId: node.bots.mimo.virtualUserId });
    await deliverPlan(node, created.id);
    await approvePlan(owner, created.id);
    const cmd = await node.bridge.nextTaskCommand(created.id, "task.develop_approved");
    const done = await node.bridge.complete(cmd.id, { ...DEVELOP_RECEIPT, prUrl });
    assert.equal(done.status, 200, done.text);
    const shown = await taskRunOf(owner, created.id);
    assert.equal((shown.body as { run: { prUrl?: string | null } | null }).run?.prUrl, prUrl);
  });
});
