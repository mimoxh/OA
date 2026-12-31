// 打包脚本自带堆上限：Windows 与 Linux 都不用手动设 NODE_OPTIONS
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { withBuildHeap } from "../../scripts/build-heap.mjs";

describe("打包时的堆上限", () => {
  it("补上上限并保留原有选项；自己设过的不改", () => {
    assert.equal(withBuildHeap(""), "--max-old-space-size=4096");
    assert.equal(withBuildHeap("--no-warnings"), "--no-warnings --max-old-space-size=4096");
    for (const own of ["--max-old-space-size=8192", "--max_old_space_size=6000 --no-warnings"]) assert.equal(withBuildHeap(own), own);
  });

  it("经系统 shell 启动的子进程确实拿到上限", () => {
    const script = "console.log(Math.round(require('v8').getHeapStatistics().heap_size_limit/1048576))";
    const r = spawnSync(`node -e "${script}"`, { shell: true, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: withBuildHeap("") } });
    assert.ok(Number(r.stdout) >= 4096, r.stdout + r.stderr);
  });

  it("两个打包脚本与 typecheck 都带上限，且没有只在 Unix 可用的写法", () => {
    for (const f of ["docker", "desktop"]) assert.match(readFileSync(`scripts/${f}/bundle-server.mjs`, "utf8"), /NODE_OPTIONS: withBuildHeap\(\)/);
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
    assert.match(scripts.typecheck, /--max-old-space-size=4096/);
    for (const [name, command] of Object.entries(scripts)) assert.doesNotMatch(command, /(^|&&\s*)[A-Z_]+=/, name);
  });
});
