// 部署文件静态检查：Docker socket 只给更新器、更新器不自动更新、镜像带版本信息
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseArgs, parseEnvContent, runBuildAndPush } from "../../scripts/docker/build-and-push.mjs";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
/** 去掉注释行后按服务切块 */
const compose = read("deploy/docker-compose.yml")
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");
const services = new Map(
  [...compose.slice(compose.indexOf("\nservices:")).matchAll(/^ {2}([\w-]+):\n((?: {4,}.*\n|\n)+)/gm)].map((m) => [m[1], m[2]]),
);
const oa = services.get("oa") ?? "";
const updater = services.get("oa-updater") ?? "";

describe("deploy/docker-compose.yml：受限更新器", () => {
  it("Docker socket 只挂给 oa-updater", () => {
    assert.deepEqual([...services.keys()], ["oa", "oa-updater"]);
    assert.doesNotMatch(oa, /docker\.sock/);
    assert.match(updater, /\/var\/run\/docker\.sock:\/var\/run\/docker\.sock/);
  });

  it("固定维护中的版本与 digest，不用已归档的 containrrr/watchtower", () => {
    assert.match(updater, /image: nickfedor\/watchtower:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}\n/);
    assert.doesNotMatch(compose, /containrrr/);
  });

  it("只响应手动触发，不定时、不在启动时更新", () => {
    assert.match(updater, /WATCHTOWER_HTTP_API_UPDATE: "true"/);
    assert.match(updater, /WATCHTOWER_HTTP_API_PERIODIC_POLLS: "false"/);
    assert.doesNotMatch(updater, /WATCHTOWER_(SCHEDULE|POLL_INTERVAL|UPDATE_ON_START|RUN_ONCE)/);
  });

  it("白名单：只有 oa-suite 带 enable 标签，更新器自己明确排除", () => {
    assert.match(updater, /WATCHTOWER_LABEL_ENABLE: "true"/);
    assert.match(updater, /command: \["oa-suite"\]/);
    assert.match(oa, /com\.centurylinklabs\.watchtower\.enable: "true"/);
    assert.match(updater, /com\.centurylinklabs\.watchtower\.enable: "false"/);
    // 作用域相同才互相可见：NAS 上另有 Watchtower 时，它不会自动更新 OA，也不会和这个更新器互相清理
    assert.match(updater, /WATCHTOWER_SCOPE: "oa-suite"/);
    for (const s of [oa, updater]) assert.match(s, /com\.centurylinklabs\.watchtower\.scope: "oa-suite"/);
  });

  it("不映射宿主机端口，不读取 OA 的 .env，令牌没有默认值", () => {
    assert.doesNotMatch(updater, /^\s+(ports|network_mode|env_file|privileged):/m);
    assert.match(updater, /WATCHTOWER_HTTP_API_TOKEN: "\$\{OA_UPDATER_TOKEN:-\}"/);
    assert.match(updater, /profiles: \["updater"\]/);
    const env = parseEnvContent(read("deploy/.env.example"));
    for (const key of ["OA_UPDATER_TOKEN", "OA_UPDATE_GHCR_TOKEN"]) assert.equal(env[key], "", key);
  });

  it("OA 指向内部地址，主源是 GHCR", () => {
    assert.match(oa, /OA_UPDATER_URL: "\$\{OA_UPDATER_URL:-http:\/\/oa-updater:8080\}"/);
    assert.match(oa, /image: \$\{OA_IMAGE:-ghcr\.io\/mimoxh\/oa-suite:latest\}/);
    const env = parseEnvContent(read("deploy/.env.example"));
    assert.equal(env.OA_IMAGE, "ghcr.io/mimoxh/oa-suite:latest");
    assert.equal(env.OA_IMAGE_PRIMARY, "ghcr.io/mimoxh/oa-suite");
    assert.equal(env.OA_UPDATE_GHCR_IMAGE, "ghcr.io/mimoxh/oa-suite:latest");
    assert.ok(env.OA_UPDATE_FORGEJO_IMAGE.startsWith("http://"));
  });
});

describe("镜像版本信息", () => {
  it("Dockerfile 的 build arg 都有默认值，并写入 env 与 OCI 标签", () => {
    const docker = read("Dockerfile");
    const runner = docker.slice(docker.indexOf("AS runner"));
    for (const [arg, label] of [["OA_IMAGE_VERSION", "version"], ["OA_IMAGE_COMMIT", "revision"], ["OA_IMAGE_BUILT_AT", "created"]]) {
      assert.match(runner, new RegExp(`ARG ${arg}=\\S+`));
      assert.match(runner, new RegExp(`${arg}=\\$\\{${arg}\\}`));
      assert.match(runner, new RegExp(`org\\.opencontainers\\.image\\.${label}="\\$\\{${arg}\\}"`));
    }
  });

  it("发版脚本把版本、完整提交号与构建时间传给 docker build；主备源标签按仓库主机判断", () => {
    const commit = "a97928b9f0a33871e0b3b868aca44b85cd122b37";
    let build: string[] = [];
    const lines: string[] = [];
    runBuildAndPush(parseArgs(["--tag", "0.1.9", "--primary", "ghcr.io/myorg/oa-suite", "--fallback", "192.168.1.20:3000/myorg/oa-suite"]), {
      env: {},
      repoRoot: ROOT,
      execFn: (cmd: string, args: string[]) => {
        if (cmd === "git") return { status: 0, stdout: `${commit}\n`, stderr: "" };
        if (args[0] === "build") build = args;
        if (args[0] === "push") return { status: 1, stdout: "", stderr: "denied" };
        return { status: 0, stdout: "sha256:1\n", stderr: "" };
      },
      log: (m: string) => lines.push(m),
      warn: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
    });
    const args = build.filter((_, i) => build[i - 1] === "--build-arg");
    assert.deepEqual(args.slice(0, 2), ["OA_IMAGE_VERSION=0.1.9", `OA_IMAGE_COMMIT=${commit}`]);
    assert.match(args[2], /^OA_IMAGE_BUILT_AT=\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    const out = lines.join("\n");
    assert.match(out, /primary \(GHCR\)/);
    assert.match(out, /fallback \(Forgejo\)/);
    assert.match(out, /docker login ghcr\.io（需带 write:packages/);
  });
});

describe("容器默认时区：服务端按本地时间渲染页面、解析日程时间", () => {
  it("镜像运行阶段默认东八区", () => {
    const docker = read("Dockerfile");
    assert.match(docker.slice(docker.indexOf("AS runner")), /^(ENV| {4})\s*TZ=Asia\/Shanghai\b/m);
  });

  it("compose 只给 oa 设默认值，可用 .env 里的 TZ 覆盖", () => {
    assert.match(oa, /^ {6}TZ: "\$\{TZ:-Asia\/Shanghai\}"$/m);
    assert.match(read("deploy/.env.example"), /^# TZ=Asia\/Shanghai$/m);
  });
});
