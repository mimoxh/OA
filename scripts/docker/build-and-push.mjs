#!/usr/bin/env node
/**
 * 本机单次构建 linux/amd64 镜像并打双标签推送至 Forgejo Container Registry + GitHub GHCR。
 *
 * 特性：
 * - 单次 `docker build --platform linux/amd64`，保证推送至两个远端的是完全同一份镜像（digest 一致）
 * - 支持显式指定版本标签（--tag 0.1.7）或自动生成 `<package.json version>-<git short SHA>`
 * - 默认同步打并推送 `:latest`（可用 --no-latest 关闭）
 * - 任一远端推送失败时打印清晰错误与排查建议，但继续尝试另一个远端，最后输出完整汇总表
 * - 零明文密钥：完全复用 `docker login` 凭据存储
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "../..");

const LOCAL_REPO = "oa-suite";
const VALID_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/**
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnvContent(content) {
  /** @type {Record<string, string>} */
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadOptionalEnvFile(envFilePath) {
  if (!envFilePath || !fs.existsSync(envFilePath)) return {};
  return parseEnvContent(fs.readFileSync(envFilePath, "utf8"));
}

/**
 * 规范化镜像仓库名（剥离误写的 :tag 或 @digest，保留 host:port/owner/repo 中的端口号）。
 */
export function normalizeImageRepo(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const atIdx = trimmed.indexOf("@");
  const withoutDigest = atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return withoutDigest.slice(0, lastColon);
  }
  return withoutDigest;
}

export function extractRegistryHost(repo) {
  const normalized = normalizeImageRepo(repo);
  if (!normalized) return "";
  const firstSlash = normalized.indexOf("/");
  if (firstSlash < 0) return "docker.io";
  const firstSeg = normalized.slice(0, firstSlash);
  if (firstSeg.includes(".") || firstSeg.includes(":") || firstSeg === "localhost") {
    return firstSeg;
  }
  return "docker.io";
}

export function validateRepoPath(repo, label) {
  const normalized = normalizeImageRepo(repo);
  if (!normalized) return { ok: false, error: `${label} 仓库地址为空` };
  if (/\s/.test(normalized)) {
    return { ok: false, error: `${label} 仓库地址不能包含空白字符：${normalized}` };
  }
  const firstSlash = normalized.indexOf("/");
  const pathPart = firstSlash >= 0 ? normalized.slice(firstSlash + 1) : normalized;
  if (/[A-Z]/.test(pathPart)) {
    return {
      ok: false,
      error: `${label} 镜像路径必须全部小写（Forgejo / GHCR 拒绝大写路径）：${normalized} → 建议改为 ${normalized.slice(0, firstSlash + 1)}${pathPart.toLowerCase()}`,
    };
  }
  return { ok: true, repo: normalized };
}

export function isPlaceholderRepo(repo) {
  return /(?:^|\/)(?:your-org|your-user|example-org)(?:\/|$)/i.test(repo);
}

export function resolveDefaultTag(repoRoot = REPO_ROOT, execFn = defaultExec) {
  let version = "0.0.0";
  const pkgPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg.version) version = String(pkg.version).trim();
    } catch {
      // ignore parse failure and fall back
    }
  }
  const gitRes = execFn("git", ["rev-parse", "--short=7", "HEAD"], { cwd: repoRoot, quiet: true });
  const sha = gitRes.status === 0 ? gitRes.stdout.trim() : "";
  return sha ? `${version}-${sha}` : version;
}

export function buildTagList(primaryTag, includeLatest) {
  const cleaned = String(primaryTag || "").trim();
  if (!cleaned || !VALID_TAG_RE.test(cleaned)) {
    throw new Error(`无效的镜像标签 "${cleaned}"（仅允许字母、数字及 . _ -，且不能以 . 或 - 开头）`);
  }
  const tags = [cleaned];
  if (includeLatest && cleaned !== "latest") {
    tags.push("latest");
  }
  return tags;
}

/** 主源与备源可以互换，仓库类型按主机判断 */
const registryName = (host) => (host === "ghcr.io" ? "GHCR" : "Forgejo");

export function classifyPushError(output, registryHost) {
  const text = String(output || "");
  const lower = text.toLowerCase();

  if (lower.includes("server gave http response to https client")) {
    return `仓库 ${registryHost} 使用 HTTP，请在 Docker Desktop (Settings → Docker Engine) 的 "insecure-registries" 中加入 "${registryHost}" 并重启 Docker`;
  }
  if (
    lower.includes("unauthorized") ||
    lower.includes("authentication required") ||
    lower.includes("denied") ||
    lower.includes("401") ||
    lower.includes("403")
  ) {
    const scopeHint =
      registryName(registryHost) === "GHCR"
        ? "需带 write:packages 权限的 GitHub PAT"
        : "需带 write:package 权限的 Forgejo Access Token";
    return `未登录或权限不足，请先执行：docker login ${registryHost}（${scopeHint}）`;
  }
  if (
    lower.includes("connection refused") ||
    lower.includes("no such host") ||
    lower.includes("i/o timeout") ||
    lower.includes("tls handshake timeout") ||
    lower.includes("context deadline exceeded") ||
    lower.includes("network is unreachable")
  ) {
    return `无法连接到 ${registryHost}，请检查网络、代理/VPN 或服务端口是否可达`;
  }
  if (lower.includes("x509:") || lower.includes("certificate")) {
    return `TLS 证书校验失败（${registryHost}），请检查证书链或将内网地址配置到 insecure-registries`;
  }
  const firstMeaningful = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return firstMeaningful || "docker push 返回非零状态，请查看上方完整错误输出";
}

export function extractDigestFromOutput(output) {
  const match = String(output || "").match(/digest:\s*(sha256:[0-9a-f]{64})/i);
  return match ? match[1] : "";
}

export function parseArgs(argv) {
  const opts = {
    tag: "",
    includeLatest: true,
    platform: "linux/amd64",
    primary: "",
    fallback: "",
    only: "all",
    skipBuild: false,
    dryRun: false,
    envFile: "",
    allowPlaceholder: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--tag":
      case "-t":
        opts.tag = nextValue();
        break;
      case "--latest":
        opts.includeLatest = true;
        break;
      case "--no-latest":
        opts.includeLatest = false;
        break;
      case "--platform":
        opts.platform = nextValue();
        break;
      case "--primary":
        opts.primary = nextValue();
        break;
      case "--fallback":
        opts.fallback = nextValue();
        break;
      case "--only":
        opts.only = nextValue().toLowerCase();
        break;
      case "--skip-build":
        opts.skipBuild = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--env-file":
        opts.envFile = nextValue();
        break;
      case "--allow-placeholder":
        opts.allowPlaceholder = true;
        break;
      default:
        if (arg.startsWith("--tag=")) opts.tag = arg.slice(6);
        else if (arg.startsWith("--platform=")) opts.platform = arg.slice(11);
        else if (arg.startsWith("--primary=")) opts.primary = arg.slice(10);
        else if (arg.startsWith("--fallback=")) opts.fallback = arg.slice(11);
        else if (arg.startsWith("--only=")) opts.only = arg.slice(7).toLowerCase();
        else if (arg.startsWith("--env-file=")) opts.envFile = arg.slice(11);
        else throw new Error(`未知参数：${arg}（使用 --help 查看用法）`);
    }
  }

  if (!["all", "primary", "fallback"].includes(opts.only)) {
    throw new Error(`--only 仅支持 all | primary | fallback，收到：${opts.only}`);
  }
  return opts;
}

export function printHelp() {
  console.log(`用法：
  node scripts/docker/build-and-push.mjs [选项]
  pnpm docker:release -- [选项]
  .\\scripts\\docker\\build-and-push.ps1 [-Tag <版本>] [-Primary <仓库>] [-Fallback <仓库>] ...

说明：
  本机单次构建 linux/amd64 镜像（oa-suite:<tag>），打双标签后依次推送至
  主源（primary）与备源（fallback），即 GitHub GHCR 与内网 Forgejo Container Registry。
  任一远端失败时不会中断另一远端的推送，并在结尾输出完整状态汇总表。

选项：
  --tag, -t <tag>         指定版本标签（如 0.1.7）；默认取 <package.json version>-<git short SHA>
  --latest / --no-latest  是否同步打并推送 latest 标签（默认开启）
  --platform <platform>   目标构建架构（默认 linux/amd64）
  --primary <repo>        主源仓库地址，优先级高于环境变量 OA_IMAGE_PRIMARY
  --fallback <repo>       备源仓库地址，优先级高于环境变量 OA_IMAGE_FALLBACK
  --only <scope>          推送范围：all（默认）| primary | fallback
  --skip-build            跳过 docker build，直接复用本机已有 oa-suite:<tag> 镜像进行打标与推送
  --env-file <path>       从指定 .env 文件读取默认仓库配置（未指定时若存在 deploy/.env 会自动读取）
  --dry-run               仅打印拟执行的 Docker 命令与汇总表，不执行构建或推送
  -h, --help              显示此帮助

环境变量（优先级低于命令行参数，高于 deploy/.env）：
  OA_IMAGE_PRIMARY        主源仓库（例：192.168.1.20:3000/myorg/oa-suite）
  OA_IMAGE_FALLBACK       备源仓库（例：ghcr.io/myorg/oa-suite）

凭据说明：
  脚本不保存任何密码或 Token，请预先执行：
    docker login <forgejo主机:端口>
    docker login ghcr.io -u <github用户名>`);
}

function defaultExec(cmd, args, { cwd = REPO_ROOT, quiet = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: quiet ? ["ignore", "pipe", "pipe"] : ["inherit", "pipe", "pipe"],
  });
  const stdout = res.stdout || "";
  const stderr = res.stderr || "";
  if (!quiet) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout,
    stderr,
    error: res.error,
  };
}

export function formatSummaryTable(rows) {
  const headers = ["远端", "状态", "完整镜像地址", "Image ID", "Digest", "说明"];
  const matrix = [
    headers,
    ...rows.map((r) => [
      r.targetLabel,
      r.status,
      r.imageRef || "-",
      r.imageId ? r.imageId.slice(0, 19) : "-",
      r.digest ? r.digest.slice(0, 23) + "…" : "-",
      r.note || "",
    ]),
  ];

  const colWidths = headers.map((_, colIdx) =>
    Math.max(...matrix.map((row) => String(row[colIdx] || "").length)),
  );

  const renderRow = (row) =>
    "| " + row.map((cell, i) => String(cell || "").padEnd(colWidths[i], " ")).join(" | ") + " |";
  const sep = "|-" + colWidths.map((w) => "-".repeat(w)).join("-|-") + "-|";

  return [renderRow(matrix[0]), sep, ...matrix.slice(1).map(renderRow)].join("\n");
}

/**
 * @typedef {{ status: number; stdout: string; stderr: string; error?: Error }} ExecResult
 * @typedef {(cmd: string, args: string[], opts?: { cwd?: string; quiet?: boolean }) => ExecResult} ExecFn
 */

/**
 * @param {ReturnType<typeof parseArgs>} opts
 * @param {{
 *   env?: Record<string, string | undefined>;
 *   repoRoot?: string;
 *   execFn?: ExecFn;
 *   log?: (msg: string) => void;
 *   warn?: (msg: string) => void;
 *   error?: (msg: string) => void;
 * }} [deps]
 */
export function runBuildAndPush(
  opts,
  {
    env = /** @type {Record<string, string | undefined>} */ (process.env),
    repoRoot = REPO_ROOT,
    execFn = defaultExec,
    log = console.log,
    warn = console.warn,
    error = console.error,
  } = {},
) {
  const defaultEnvPath = path.join(repoRoot, "deploy", ".env");
  const envFileToRead = opts.envFile
    ? path.resolve(opts.envFile)
    : fs.existsSync(defaultEnvPath)
      ? defaultEnvPath
      : "";
  if (opts.envFile && !fs.existsSync(envFileToRead)) {
    throw new Error(`指定的 --env-file 不存在：${envFileToRead}`);
  }
  const fileEnv = loadOptionalEnvFile(envFileToRead);

  const rawPrimary = opts.primary || env.OA_IMAGE_PRIMARY || fileEnv.OA_IMAGE_PRIMARY || "";
  const rawFallback = opts.fallback || env.OA_IMAGE_FALLBACK || fileEnv.OA_IMAGE_FALLBACK || "";

  const resolvedTag = opts.tag || resolveDefaultTag(repoRoot, execFn);
  const tags = buildTagList(resolvedTag, opts.includeLatest);
  const primaryTag = tags[0];
  const canonicalLocalRef = `${LOCAL_REPO}:${primaryTag}`;

  const allTargets = [
    { key: "primary", rawRepo: rawPrimary },
    { key: "fallback", rawRepo: rawFallback },
  ]
    .map((t) => ({ ...t, label: t.rawRepo.trim() ? `${t.key} (${registryName(extractRegistryHost(t.rawRepo))})` : t.key }))
    .filter((t) => opts.only === "all" || opts.only === t.key);

  const preparedTargets = allTargets.map((t) => {
    if (!t.rawRepo.trim()) {
      return { ...t, repo: "", skipped: true, skipReason: "未配置仓库地址" };
    }
    const check = validateRepoPath(t.rawRepo, t.label);
    if (!check.ok) {
      throw new Error(check.error);
    }
    const placeholder = isPlaceholderRepo(check.repo);
    if (placeholder && !opts.allowPlaceholder) {
      if (opts.dryRun) {
        warn(`[WARN] ${t.label} 使用了占位仓库地址 ${check.repo}（dry-run 模式继续演示）`);
      } else {
        throw new Error(
          `${t.label} 仍为模板占位地址 "${check.repo}"，请配置真实的 OA_IMAGE_${t.key.toUpperCase()} 或通过 --${t.key} 传入`,
        );
      }
    }
    return { ...t, repo: check.repo, registryHost: extractRegistryHost(check.repo), skipped: false };
  });

  const activeTargets = preparedTargets.filter((t) => !t.skipped);
  if (activeTargets.length === 0) {
    throw new Error(
      "未配置任何待推送的目标仓库。请通过 --primary / --fallback、环境变量 OA_IMAGE_PRIMARY / OA_IMAGE_FALLBACK 或 deploy/.env 配置仓库地址。",
    );
  }

  log("=== OA 单次构建 & 双镜像仓库推送 ===");
  log(`模式       : ${opts.dryRun ? "DRY-RUN（仅演练，不执行真实构建或推送）" : "正式执行"}`);
  log(`平台架构   : ${opts.platform}`);
  log(`构建步骤   : ${opts.skipBuild ? `跳过（复用本地 ${canonicalLocalRef}）` : "本机单次构建"}`);
  log(`目标标签   : ${tags.join(", ")}`);
  if (envFileToRead) {
    log(`默认配置源 : ${envFileToRead}`);
  }
  log("");

  // 1. 单点构建或校验本机已有镜像
  let imageId = opts.dryRun ? "sha256:dry-run-local-image" : "";
  if (!opts.skipBuild) {
    const buildArgs = ["build", "--platform", opts.platform];
    for (const t of tags) {
      buildArgs.push("-t", `${LOCAL_REPO}:${t}`);
    }
    // 写进镜像的 env 与 OCI 标签，OA 据此判断有没有新版本
    const head = execFn("git", ["rev-parse", "HEAD"], { cwd: repoRoot, quiet: true });
    const commit = head.status === 0 ? head.stdout.trim() : "";
    buildArgs.push("--build-arg", `OA_IMAGE_VERSION=${primaryTag}`);
    if (/^[0-9a-f]{40}$/.test(commit)) buildArgs.push("--build-arg", `OA_IMAGE_COMMIT=${commit}`);
    else warn("[WARN] 读不到 git 提交号，这个镜像无法用于检查更新");
    buildArgs.push("--build-arg", `OA_IMAGE_BUILT_AT=${new Date().toISOString()}`);
    buildArgs.push("-f", "Dockerfile", ".");

    log(`[1/2] 构建单一基准镜像：docker ${buildArgs.join(" ")}`);
    if (!opts.dryRun) {
      const buildRes = execFn("docker", buildArgs, { cwd: repoRoot });
      if (buildRes.status !== 0) {
        error("[ERROR] docker build 失败，已终止后续推送。");
        return { exitCode: 1, imageId: "", rows: [] };
      }
    }
  } else {
    log(`[1/2] 跳过构建，检查本机已有镜像：${canonicalLocalRef}`);
  }

  if (!opts.dryRun) {
    const idRes = execFn("docker", ["image", "inspect", "--format", "{{.Id}}", canonicalLocalRef], {
      cwd: repoRoot,
      quiet: true,
    });
    if (idRes.status !== 0 || !idRes.stdout.trim()) {
      error(`[ERROR] 本机未找到镜像 ${canonicalLocalRef}。请去掉 --skip-build 重新构建，或确认标签名正确。`);
      return { exitCode: 1, imageId: "", rows: [] };
    }
    imageId = idRes.stdout.trim();

    const archRes = execFn("docker", ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", canonicalLocalRef], {
      cwd: repoRoot,
      quiet: true,
    });
    const actualPlatform = archRes.status === 0 ? archRes.stdout.trim() : "";
    if (actualPlatform && actualPlatform !== opts.platform) {
      warn(`[WARN] 本地镜像平台为 ${actualPlatform}，与目标平台 ${opts.platform} 不一致，请确认是否为预期架构！`);
    }
    log(`      基准镜像 Image ID: ${imageId}${actualPlatform ? ` (${actualPlatform})` : ""}`);
  }

  log("");
  log("[2/2] 依次打标签并推送至目标镜像仓库（单边失败不中断另一远端）");

  const summaryRows = [];
  let failedTargetCount = 0;
  let succeededTargetCount = 0;

  for (const target of preparedTargets) {
    if (target.skipped) {
      summaryRows.push({
        targetKey: target.key,
        targetLabel: target.label,
        status: "SKIPPED",
        imageRef: "-",
        imageId: "",
        digest: "",
        note: target.skipReason,
      });
      continue;
    }

    log(`\n--- 目标：${target.label} (${target.repo}) ---`);
    let targetHasFailure = false;

    for (const tag of tags) {
      const remoteRef = `${target.repo}:${tag}`;
      if (opts.dryRun) {
        log(`  [DRY-RUN] docker tag ${canonicalLocalRef} ${remoteRef}`);
        log(`  [DRY-RUN] docker push ${remoteRef}`);
        summaryRows.push({
          targetKey: target.key,
          targetLabel: target.label,
          status: "DRY-RUN",
          imageRef: remoteRef,
          imageId,
          digest: "",
          note: "演练模式未实际推送",
        });
        continue;
      }

      log(`  -> docker tag ${canonicalLocalRef} ${remoteRef}`);
      const tagRes = execFn("docker", ["tag", canonicalLocalRef, remoteRef], { cwd: repoRoot });
      if (tagRes.status !== 0) {
        targetHasFailure = true;
        const hint = `docker tag 失败：${(tagRes.stderr || tagRes.stdout).trim()}`;
        error(`  [ERROR] ${hint}`);
        summaryRows.push({
          targetKey: target.key,
          targetLabel: target.label,
          status: "FAILED",
          imageRef: remoteRef,
          imageId,
          digest: "",
          note: hint,
        });
        break;
      }

      log(`  -> docker push ${remoteRef}`);
      const pushRes = execFn("docker", ["push", remoteRef], { cwd: repoRoot });
      if (pushRes.status !== 0) {
        targetHasFailure = true;
        const combined = `${pushRes.stdout}\n${pushRes.stderr}`;
        const hint = classifyPushError(combined, target.registryHost);
        error(`  [ERROR] 推送 ${remoteRef} 失败！`);
        error(`  [HINT]  ${hint}`);
        summaryRows.push({
          targetKey: target.key,
          targetLabel: target.label,
          status: "FAILED",
          imageRef: remoteRef,
          imageId,
          digest: "",
          note: hint,
        });
        // 当前远端的第一个标签若因认证/网络失败，不再对同一远端重复尝试剩余标签，直接切去下一远端
        break;
      }

      let digest = extractDigestFromOutput(`${pushRes.stdout}\n${pushRes.stderr}`);
      if (!digest) {
        const rdRes = execFn("docker", ["image", "inspect", "--format", "{{json .RepoDigests}}", remoteRef], {
          cwd: repoRoot,
          quiet: true,
        });
        if (rdRes.status === 0) {
          try {
            const digests = JSON.parse(rdRes.stdout.trim() || "[]");
            const matched = digests.find((d) => typeof d === "string" && d.startsWith(`${target.repo}@`));
            if (matched) digest = matched.slice(matched.indexOf("@") + 1);
          } catch {
            // ignore
          }
        }
      }

      summaryRows.push({
        targetKey: target.key,
        targetLabel: target.label,
        status: "OK",
        imageRef: remoteRef,
        imageId,
        digest,
        note: "推送成功",
      });
    }

    if (!opts.dryRun) {
      if (targetHasFailure) failedTargetCount += 1;
      else succeededTargetCount += 1;
    }
  }

  log("\n=== 推送结果汇总 ===");
  log(formatSummaryTable(summaryRows));

  if (!opts.dryRun && failedTargetCount > 0) {
    const failedKeys = [...new Set(summaryRows.filter((r) => r.status === "FAILED").map((r) => r.targetKey))];
    log("");
    warn(
      `[SUMMARY] 完成：${succeededTargetCount}/${activeTargets.length} 个远端成功，${failedTargetCount} 个远端失败。`,
    );
    for (const k of failedKeys) {
      warn(
        `[RETRY]   修复后可跳过构建仅重试 ${k}：node scripts/docker/build-and-push.mjs --tag ${primaryTag}${opts.includeLatest ? "" : " --no-latest"} --skip-build --only ${k}`,
      );
    }
    return { exitCode: 1, imageId, rows: summaryRows };
  }

  if (opts.dryRun) {
    log("\n[SUMMARY] DRY-RUN 完成，未执行实际构建或推送。");
  } else {
    log(`\n[SUMMARY] 全部完成：${succeededTargetCount}/${activeTargets.length} 个远端推送成功（同一镜像 Image ID: ${imageId}）。`);
  }

  return { exitCode: 0, imageId, rows: summaryRows };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(__filename);
}

if (isMainModule()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runBuildAndPush(opts);
    process.exit(result.exitCode);
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
