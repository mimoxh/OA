import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildTagList,
  classifyPushError,
  extractDigestFromOutput,
  extractRegistryHost,
  normalizeImageRepo,
  parseArgs,
  parseEnvContent,
  runBuildAndPush,
  validateRepoPath,
} from "../../scripts/docker/build-and-push.mjs";

const REPO_ROOT = process.cwd();

function mkTmp(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("deploy/ 标准化布局与文件完整性", () => {
  it("已移除根目录 .nas 后缀文件，并保留根目录本地开发用配置", () => {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, "docker-compose.nas.yml")), false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, ".env.nas.example")), false);

    // 根目录保留开发用 docker-compose.yml (redis/postgres) 与 .env.example
    const devCompose = fs.readFileSync(path.join(REPO_ROOT, "docker-compose.yml"), "utf8");
    assert.match(devCompose, /redis:7/);
    assert.match(devCompose, /postgres:16/);

    const devEnv = fs.readFileSync(path.join(REPO_ROOT, ".env.example"), "utf8");
    assert.match(devEnv, /DATABASE_URL="file:\.\/prisma\/dev\.db"/);

    // 生产部署统一收口在 deploy/
    const prodCompose = fs.readFileSync(path.join(REPO_ROOT, "deploy/docker-compose.yml"), "utf8");
    assert.match(prodCompose, /image:\s*\$\{OA_IMAGE:-ghcr\.io\/mimoxh\/oa-suite:latest\}/);
    assert.match(prodCompose, /OA_MOBILE_DIR:-.*:\/data\/mobile:ro/);
    assert.match(prodCompose, /\$\{OA_ENV_FILE:-\.env\}/);
    assert.equal(prodCompose.includes(".env.nas"), false);

    const prodEnv = fs.readFileSync(path.join(REPO_ROOT, "deploy/.env.example"), "utf8");
    const parsed = parseEnvContent(prodEnv);
    assert.ok(parsed.OA_IMAGE);
    assert.ok(parsed.OA_IMAGE_PRIMARY);
    assert.ok(parsed.OA_IMAGE_FALLBACK);
    assert.equal(parsed.OA_IMAGE_TAG, "latest");
  });

  it("deploy/update-oa.sh 使用纯 LF 换行符（避免 Windows 检出导致 Linux NAS 无法执行）", () => {
    const raw = fs.readFileSync(path.join(REPO_ROOT, "deploy/update-oa.sh"));
    assert.equal(raw.includes(0x0d), false, "deploy/update-oa.sh 不得包含 CR (\\r) 字符");
  });
});

describe("build-and-push.mjs 镜像地址解析、校验与错误诊断", () => {
  it("正确处理 host:port/owner/repo，不把端口号误判为 tag", () => {
    assert.equal(normalizeImageRepo("192.168.1.20:3000/myorg/oa-suite"), "192.168.1.20:3000/myorg/oa-suite");
    assert.equal(normalizeImageRepo("192.168.1.20:3000/myorg/oa-suite:0.1.7"), "192.168.1.20:3000/myorg/oa-suite");
    assert.equal(normalizeImageRepo("ghcr.io/myorg/oa-suite:latest"), "ghcr.io/myorg/oa-suite");
    assert.equal(
      normalizeImageRepo("ghcr.io/myorg/oa-suite@sha256:0123456789abcdef"),
      "ghcr.io/myorg/oa-suite",
    );
    assert.equal(extractRegistryHost("192.168.1.20:3000/myorg/oa-suite"), "192.168.1.20:3000");
    assert.equal(extractRegistryHost("ghcr.io/myorg/oa-suite"), "ghcr.io");
  });

  it("拒绝大写镜像路径，并去重 latest 标签", () => {
    assert.equal(validateRepoPath("ghcr.io/MyOrg/OA", "GHCR").ok, false);
    assert.equal(validateRepoPath("192.168.1.20:3000/myorg/oa-suite", "Forgejo").ok, true);

    assert.deepEqual(buildTagList("0.1.7", true), ["0.1.7", "latest"]);
    assert.deepEqual(buildTagList("0.1.7", false), ["0.1.7"]);
    assert.deepEqual(buildTagList("latest", true), ["latest"]);
    assert.throws(() => buildTagList("-bad", true), /无效的镜像标签/);
  });

  it("能分类识别 HTTP insecure-registries、未登录 401/denied 与网络超时错误", () => {
    const httpHint = classifyPushError(
      "Get https://192.168.1.20:3000/v2/: http: server gave HTTP response to HTTPS client",
      "192.168.1.20:3000",
    );
    assert.match(httpHint, /insecure-registries/);

    const authHint = classifyPushError("denied: permission_denied", "ghcr.io");
    assert.match(authHint, /docker login ghcr\.io/);
    assert.match(authHint, /write:packages/);

    const netHint = classifyPushError("dial tcp 192.168.1.20:3000: connect: connection refused", "192.168.1.20:3000");
    assert.match(netHint, /无法连接/);

    assert.equal(
      extractDigestFromOutput("0.1.7: digest: sha256:" + "a".repeat(64) + " size: 1234"),
      "sha256:" + "a".repeat(64),
    );
  });
});

describe("build-and-push.mjs 单次构建、双源容错与演练模拟", () => {
  it("正常流程：仅执行一次 docker build --platform linux/amd64，同一镜像推往双仓库", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const logs: string[] = [];
    const fakeId = "sha256:" + "1".repeat(64);
    const fakeDigest = "sha256:" + "a".repeat(64);

    const execFn = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === "docker" && args[0] === "image" && args[1] === "inspect") {
        if (args[3] === "{{.Id}}") return { status: 0, stdout: `${fakeId}\n`, stderr: "" };
        if (args[3] === "{{.Os}}/{{.Architecture}}") return { status: 0, stdout: "linux/amd64\n", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "push") {
        return { status: 0, stdout: `pushed: digest: ${fakeDigest} size: 2048\n`, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const opts = parseArgs([
      "--tag",
      "0.1.7",
      "--primary",
      "192.168.1.20:3000/myorg/oa-suite",
      "--fallback",
      "ghcr.io/myorg/oa-suite",
    ]);
    const res = runBuildAndPush(opts, {
      env: {},
      repoRoot: REPO_ROOT,
      execFn,
      log: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(m),
      error: (m: string) => logs.push(m),
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.imageId, fakeId);

    const buildCalls = calls.filter((c) => c.cmd === "docker" && c.args[0] === "build");
    assert.equal(buildCalls.length, 1, "必须只执行一次 docker build");
    // 版本信息由 tests/docker/update-deploy.test.ts 检查
    assert.deepEqual(buildCalls[0].args.filter((a, i, all) => a !== "--build-arg" && all[i - 1] !== "--build-arg"), [
      "build",
      "--platform",
      "linux/amd64",
      "-t",
      "oa-suite:0.1.7",
      "-t",
      "oa-suite:latest",
      "-f",
      "Dockerfile",
      ".",
    ]);

    const pushTargets = calls.filter((c) => c.cmd === "docker" && c.args[0] === "push").map((c) => c.args[1]);
    assert.deepEqual(pushTargets, [
      "192.168.1.20:3000/myorg/oa-suite:0.1.7",
      "192.168.1.20:3000/myorg/oa-suite:latest",
      "ghcr.io/myorg/oa-suite:0.1.7",
      "ghcr.io/myorg/oa-suite:latest",
    ]);
    assert.equal(res.rows.filter((r: { status: string }) => r.status === "OK").length, 4);
  });

  it("容错推送：primary（Forgejo）推送失败时继续推送 fallback（GHCR）并输出汇总与重试提示", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const fakeId = "sha256:" + "2".repeat(64);
    const fakeDigest = "sha256:" + "b".repeat(64);

    const execFn = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === "docker" && args[0] === "image" && args[1] === "inspect") {
        if (args[3] === "{{.Id}}") return { status: 0, stdout: `${fakeId}\n`, stderr: "" };
        return { status: 0, stdout: "linux/amd64\n", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "push") {
        if (args[1].startsWith("192.168.1.20:3000/")) {
          return { status: 1, stdout: "", stderr: "http: server gave HTTP response to HTTPS client\n" };
        }
        return { status: 0, stdout: `digest: ${fakeDigest} size: 1000\n`, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const opts = parseArgs([
      "--tag",
      "0.1.7",
      "--primary",
      "192.168.1.20:3000/myorg/oa-suite",
      "--fallback",
      "ghcr.io/myorg/oa-suite",
    ]);
    const res = runBuildAndPush(opts, {
      env: {},
      repoRoot: REPO_ROOT,
      execFn,
      log: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(m),
      error: (m: string) => errors.push(m),
    });

    assert.equal(res.exitCode, 1);
    assert.ok(errors.some((e) => e.includes("insecure-registries")));
    const fallbackRows = res.rows.filter((r: { targetKey: string }) => r.targetKey === "fallback");
    assert.equal(fallbackRows.length, 2);
    assert.ok(fallbackRows.every((r: { status: string }) => r.status === "OK"));
    assert.ok(logs.some((l) => l.includes("--skip-build --only primary")));
  });

  it("支持 --skip-build、--only fallback、--no-latest 与 --env-file 优先级", () => {
    const tmp = mkTmp("oa-push-env-");
    try {
      const envFile = path.join(tmp, ".env");
      fs.writeFileSync(
        envFile,
        "OA_IMAGE_PRIMARY=192.168.1.20:3000/fileorg/oa-suite\nOA_IMAGE_FALLBACK=ghcr.io/fileorg/oa-suite\n",
      );

      const calls: Array<{ cmd: string; args: string[] }> = [];
      const execFn = (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        if (cmd === "docker" && args[0] === "image" && args[1] === "inspect") {
          return { status: 0, stdout: "sha256:333333333333333333333333\n", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      };

      const opts = parseArgs(["--tag", "0.1.8", "--no-latest", "--skip-build", "--only", "fallback", "--env-file", envFile]);
      const res = runBuildAndPush(opts, {
        env: { OA_IMAGE_FALLBACK: "ghcr.io/envorg/oa-suite" },
        repoRoot: REPO_ROOT,
        execFn,
        log: () => {},
        warn: () => {},
        error: () => {},
      });

      assert.equal(res.exitCode, 0);
      assert.equal(calls.some((c) => c.args[0] === "build"), false);
      const pushes = calls.filter((c) => c.args[0] === "push").map((c) => c.args[1]);
      assert.deepEqual(pushes, ["ghcr.io/envorg/oa-suite:0.1.8"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("--dry-run 不调用任何 docker build/tag/push 命令", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const execFn = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "abc1234\n", stderr: "" };
    };
    const opts = parseArgs([
      "--dry-run",
      "--primary",
      "192.168.1.20:3000/myorg/oa-suite",
      "--fallback",
      "ghcr.io/myorg/oa-suite",
    ]);
    const res = runBuildAndPush(opts, {
      env: {},
      repoRoot: REPO_ROOT,
      execFn,
      log: () => {},
      warn: () => {},
      error: () => {},
    });

    assert.equal(res.exitCode, 0);
    assert.equal(calls.some((c) => c.cmd === "docker"), false);
    assert.equal(res.rows.length, 4);
    assert.ok(res.rows.every((r: { status: string }) => r.status === "DRY-RUN"));
  });
});
