// verify-oa 技能有两份：.agents/skills 为准，.claude/skills 是给 Claude Code 的镜像
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test(".claude/skills/verify-oa 与 .agents/skills/verify-oa 完全一致", () => {
  const run = spawnSync(process.execPath, [".agents/skills/verify-oa/scripts/sync-claude-copy.mjs", "--check"], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
