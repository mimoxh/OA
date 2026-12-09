import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveBranch, deriveGroupKey, deriveSessionTitle } from "@/lib/orca/v3/session-derive";

describe("v3 session-derive", () => {
  it("deriveSessionTitle 只删除标题中的路径 token，保留其余文字", () => {
    assert.equal(deriveSessionTitle("修复 /Users/mimox/project/src/a.ts 的登录问题", {}), "修复 的登录问题");
    assert.equal(deriveSessionTitle("检查 C:\\work\\repo\\src\\a.ts 并修复", {}), "检查 并修复");
  });

  it("标题为空或只有路径时回退到 worktree/bot · agent", () => {
    assert.equal(deriveSessionTitle("/Users/mimox/project", { worktreeName: "wt-login", agent: "Claude" }), "wt-login · Claude");
    assert.equal(deriveSessionTitle("", { botName: "Mimo" }), "Mimo · Agent");
  });

  it("deriveGroupKey 识别 bot-group-member pane 与文件夹组工作区", () => {
    assert.deepEqual(
      deriveGroupKey({ installationId: "inst", workspaceKey: "ws1", paneKey: "bot-group-member-42" }),
      { groupKey: "inst:group:ws1", chatKind: "group" },
    );
    assert.deepEqual(
      deriveGroupKey({ installationId: "inst", workspaceKey: "ws2", workspaceKind: "folder", worktreeName: "开发组" }),
      { groupKey: "inst:group:ws2", chatKind: "group" },
    );
    assert.deepEqual(deriveGroupKey({ installationId: "inst", workspaceKey: "ws3", worktreeName: "普通仓库" }), { groupKey: null, chatKind: null });
  });

  it("deriveBranch 优先 session.branch，缺省回落 worktree.branch", () => {
    assert.equal(deriveBranch({ branch: "feature" }, { branch: "main" }), "feature");
    assert.equal(deriveBranch({}, { branch: "main" }), "main");
    assert.equal(deriveBranch({}, null), null);
  });
});
