#!/usr/bin/env node
/**
 * OA <-> Orca 跨平台单文件同步桥接器（Node.js 20+ 零外部依赖）。
 *
 * 仅依赖 Node 内置模块（node:fs / node:path / node:os / node:child_process / node:crypto / node:url / 原生 fetch），
 * 可脱离 OA 仓库在 Windows / macOS / Linux 开发机上独立运行，将本机及 paired server 的 Orca 主机、仓库、
 * 分支/提交、活跃 Worktree、专职 Bot 花名册及 Items、脱敏后的会话全文增量推送至 OA。
 *
 * 用法：
 *   node oa-orca-bridge.mjs --pair --url <OA地址> --code <配对码> [--name <节点名>]
 *   node oa-orca-bridge.mjs --sync
 *   node oa-orca-bridge.mjs --watch [--interval 60]
 *   node oa-orca-bridge.mjs --status
 *   node oa-orca-bridge.mjs --dry-run
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BRIDGE_VERSION = "1.0.0";
const USER_AGENT = `oa-orca-bridge/${BRIDGE_VERSION}`;
const REDACTED = "[REDACTED]";
const DEFAULT_ENV_TIMEOUT_MS = 8_000;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

const HELP = `OA <-> Orca 同步桥接器 v${BRIDGE_VERSION}

用法：
  node oa-orca-bridge.mjs --pair --url <OA地址> --code <一次性配对码> [--name <节点名>]
  node oa-orca-bridge.mjs --sync [--dry-run]
  node oa-orca-bridge.mjs --watch [--interval 60]
  node oa-orca-bridge.mjs --status

选项：
  --pair                 使用一次性配对码绑定此开发机并保存长效凭据（0600），随后执行首次同步
  --sync                 执行一次增量同步
  --watch                守护进程模式：定时执行增量同步
  --interval <秒>        --watch 同步间隔秒数（默认 60，范围 15–3600）
  --status               查看当前节点配对状态与本地缓存统计（不打印明文 Token）
  --dry-run              仅采集并脱敏打印摘要，不上传 OA
  --no-sync              仅与 --pair 联用：配对保存凭据后不立即同步
  --url <地址>           OA 访问地址，例如 http://192.168.124.220:3001
  --code <配对码>        OA「Orca 研发」生成的一次性配对码（oapair_...）
  --name <节点名>        自定义节点显示名称（默认本机主机名）
  --config <路径>        配置文件路径（默认 ~/.orca/oa-orca-bridge.json）
  --orca <路径>          orca 可执行文件路径（默认 ORCA_CLI_COMMAND / orca / Linux 下 orca-ide）
  -h, --help             显示帮助`;

export class BridgeUsageError extends Error {}

// ── 1. 本地上传前强脱敏（与 OA 服务端 src/lib/orca/redact.ts 保持一致） ──

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTH_BEARER_HEADER_RE = /(Authorization\s*:\s*Bearer\s+)[^\s"'`<>]+/gi;
const BARE_BEARER_RE = /(\bBearer\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/-]{12,}=*/gi;
const SK_TOKEN_RE = /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}\b/g;
const GH_CLASSIC_RE = /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}\b/g;
const GH_PAT_RE = /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}\b/g;
const GL_PAT_RE = /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}\b/g;
const SLACK_TOKEN_RE = /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{16,}\b/g;
const OA_TOKENS_RE = /(?<![A-Za-z0-9])(?:oa_orca|oapair|oacat|whsec|hpair)_[A-Za-z0-9_-]{6,}\b/g;
const AUTH_SECRET_ENV_RE = /(\bAUTH_SECRET\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`#]+)/g;
const QUERY_SECRET_RE = /([?&](?:token|access_token|private_token|auth_token|api_key|apikey|secret|client_secret|password)=)[^&\s"'`<>#]+/gi;
const SENSITIVE_QUERY_KEY_RE = /^(?:token|access_token|private_token|auth_token|api_key|apikey|secret|client_secret|password|sig|signature|auth)$/i;
const HOST_PATH_RE =
  /(?:^|[\s:])(?:\/(?:Users|home|private|var|tmp|opt|mnt|root|etc|srv|Volumes|Applications|Library|System|usr|bin)\/|[A-Za-z]:[\\/]|\\\\|~[\\/])/;

/**
 * 本地上传前强脱敏纯函数：遮蔽 Bearer Token、API Keys、GitHub/GitLab/Slack PAT、OA Token、
 * AUTH_SECRET、URL 查询串凭据与 PEM 私钥块为 [REDACTED]。
 * @param {string} input
 */
export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return input ?? "";
  return input
    .replace(PEM_PRIVATE_KEY_RE, REDACTED)
    .replace(AUTH_BEARER_HEADER_RE, `$1${REDACTED}`)
    .replace(BARE_BEARER_RE, `$1${REDACTED}`)
    .replace(SK_TOKEN_RE, REDACTED)
    .replace(GH_CLASSIC_RE, REDACTED)
    .replace(GH_PAT_RE, REDACTED)
    .replace(GL_PAT_RE, REDACTED)
    .replace(SLACK_TOKEN_RE, REDACTED)
    .replace(OA_TOKENS_RE, REDACTED)
    .replace(AUTH_SECRET_ENV_RE, `$1${REDACTED}`)
    .replace(QUERY_SECRET_RE, `$1${REDACTED}`);
}

// ── 2. 参数与可执行文件解析 ──

export function defaultConfigPath(home = os.homedir()) {
  return path.join(home, ".orca", "oa-orca-bridge.json");
}

export function statePathForConfig(configPath) {
  return configPath.replace(/\.json$/i, "") + "-state.json";
}

/**
 * 解析 orca CLI 可执行文件：
 * 1. --orca 显式指定；
 * 2. ORCA_CLI_COMMAND / ORCA_CLI_PATH；
 * 3. Linux 非 Orca 终端下优先使用 orca-ide（避免误触 /usr/bin/orca GNOME 屏幕阅读器）；
 * 4. Windows 下优先探测 PATH 中的原生 orca.exe，若未命中（或仅有 .cmd）则探测
 *    %LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe 原生二进制（保持 execFile 零 Shell 拼接安全）；
 * 5. 默认 orca。
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @param {string | null} [explicit]
 * @param {(p: string) => boolean} [exists]
 */
export function resolveOrcaBin(env = process.env, platform = process.platform, explicit = null, exists = fs.existsSync) {
  if (explicit && explicit.trim()) return explicit.trim();
  if (env.ORCA_CLI_COMMAND?.trim()) return env.ORCA_CLI_COMMAND.trim();
  if (env.ORCA_CLI_PATH?.trim()) return env.ORCA_CLI_PATH.trim();
  if (platform === "linux" && !env.ORCA_TERMINAL_HANDLE && !env.ORCA_DEV_REPO_ROOT) return "orca-ide";
  if (platform === "win32") {
    const pathVar = env.PATH || env.Path || "";
    for (const rawDir of pathVar.split(";")) {
      const dir = rawDir.trim().replace(/^"|"$/g, "");
      if (!dir) continue;
      const exe = path.win32.join(dir, "orca.exe");
      if (exists(exe)) return exe;
    }
    const localAppData = env.LOCALAPPDATA?.trim() || (env.USERPROFILE?.trim() ? path.win32.join(env.USERPROFILE.trim(), "AppData", "Local") : "");
    if (localAppData) {
      const candidate = path.win32.join(localAppData, "Programs", "orca", "resources", "bin", "orca.exe");
      if (exists(candidate)) return candidate;
    }
    const programFiles = env.ProgramFiles?.trim();
    if (programFiles) {
      const candidate = path.win32.join(programFiles, "orca", "resources", "bin", "orca.exe");
      if (exists(candidate)) return candidate;
    }
  }
  return "orca";
}

export const resolveOrcaCli = resolveOrcaBin;

export function parseArgs(argv, env = process.env) {
  const opts = {
    mode: null,
    url: env.OA_URL?.trim() || null,
    code: null,
    name: null,
    intervalSec: 60,
    dryRun: false,
    noSync: false,
    configPath: env.OA_ORCA_BRIDGE_CONFIG?.trim() || defaultConfigPath(),
    orcaBin: null,
    help: false,
  };
  const VALUE_FLAGS = {
    "--url": "url",
    "--code": "code",
    "--name": "name",
    "--interval": "interval",
    "--config": "configPath",
    "--orca": "orcaBin",
  };

  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline = null;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 0) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--pair") opts.mode = "pair";
    else if (arg === "--sync") opts.mode = "sync";
    else if (arg === "--watch") opts.mode = "watch";
    else if (arg === "--status") opts.mode = "status";
    else if (arg === "--dry-run") {
      opts.dryRun = true;
      if (!opts.mode) opts.mode = "sync";
    } else if (arg === "--no-sync") opts.noSync = true;
    else if (arg in VALUE_FLAGS) {
      const val = inline ?? argv[++i];
      if (val === undefined || (inline === null && val.startsWith("--"))) throw new BridgeUsageError(`${arg} 需要提供参数值`);
      const key = VALUE_FLAGS[arg];
      if (key === "interval") {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 15 || n > 3600) throw new BridgeUsageError("--interval 必须在 15 到 3600 秒之间");
        opts.intervalSec = Math.round(n);
      } else {
        opts[key] = val.trim();
      }
    } else {
      throw new BridgeUsageError(`未知参数：${arg}（运行 --help 查看帮助）`);
    }
  }

  if (opts.help) return opts;
  if (!opts.mode) opts.mode = "sync";
  if (opts.url) {
    let u;
    try {
      u = new URL(/^https?:\/\//i.test(opts.url) ? opts.url : `http://${opts.url}`);
    } catch {
      throw new BridgeUsageError(`OA 地址格式不正确：${opts.url}`);
    }
    opts.url = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  }
  if (opts.mode === "pair") {
    if (!opts.url) throw new BridgeUsageError("--pair 必须指定 --url <OA地址>");
    if (!opts.code) throw new BridgeUsageError("--pair 必须指定 --code <一次性配对码>");
  }
  return opts;
}

// ── 3. Git 远端解析与只读信息采集（execFile 数组传参，严禁拼接 Shell） ──

function stripGitSuffix(p) {
  return p.replace(/\/+$/, "").replace(/\.git$/i, "");
}

function isLanHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".lan") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

export function parseGitRemoteUrl(name, rawUrl) {
  const remoteName = String(name || "origin").trim() || "origin";
  const raw = String(rawUrl || "").trim();
  if (!raw) return { name: remoteName, url: "", provider: "other", webUrl: null };
  const infer = (host) => {
    const h = host.toLowerCase();
    const r = remoteName.toLowerCase();
    if (h === "github.com" || h.endsWith(".github.com")) return "github";
    if (h === "gitlab.com" || h.includes("gitlab")) return "gitlab";
    if (h.includes("forgejo") || h.includes("gitea") || r.includes("forgejo") || r.includes("gitea") || isLanHost(h)) return "forgejo";
    return "other";
  };

  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      const hp = u.port ? `${u.hostname}:${u.port}` : u.hostname;
      return {
        name: remoteName,
        url: redactSecrets(`${u.protocol}//${hp}${u.pathname}`),
        provider: infer(u.hostname),
        webUrl: redactSecrets(`${u.protocol}//${hp}${stripGitSuffix(u.pathname)}`),
      };
    } catch {
      return { name: remoteName, url: "", provider: "other", webUrl: null };
    }
  }
  if (/^ssh:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      const scheme = isLanHost(u.hostname) ? "http" : "https";
      const cleanPath = stripGitSuffix(u.pathname);
      return {
        name: remoteName,
        url: redactSecrets(`ssh://${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname}`),
        provider: infer(u.hostname),
        webUrl: cleanPath.length > 1 ? redactSecrets(`${scheme}://${u.hostname}${cleanPath}`) : null,
      };
    } catch {
      return { name: remoteName, url: "", provider: "other", webUrl: null };
    }
  }
  const scp = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):([^\s]+)$/.exec(raw);
  if (scp) {
    const host = scp[1];
    const cleanPath = "/" + stripGitSuffix(scp[2].replace(/^\/+/, ""));
    const scheme = isLanHost(host) ? "http" : "https";
    return {
      name: remoteName,
      url: redactSecrets(`${host}:${scp[2]}`),
      provider: infer(host),
      webUrl: cleanPath.length > 1 ? redactSecrets(`${scheme}://${host}${cleanPath}`) : null,
    };
  }
  return { name: remoteName, url: redactSecrets(raw).slice(0, 300), provider: "other", webUrl: null };
}

function looksLikeHostPath(value) {
  const s = String(value || "").trim();
  if (!s) return false;
  return s.startsWith("/") || s.includes("\\") || /^[A-Za-z]:[\\/]/.test(s) || /^~[\\/]/.test(s) || HOST_PATH_RE.test(s);
}

/** 剥离 worktreeId 中的宿主机磁盘绝对路径，保留稳定匿名短 ID */
export function sanitizeWorktreeId(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const sha12 = (v) => createHash("sha256").update(v, "utf8").digest("hex").slice(0, 12);
  const sep = s.indexOf("::");
  if (sep >= 0) {
    const prefix = s.slice(0, sep).trim();
    const suffix = s.slice(sep + 2).trim();
    const safePrefix = !prefix || looksLikeHostPath(prefix) || /[\\/:]/.test(prefix) ? `repo_${sha12(prefix || s)}` : prefix;
    if (!suffix) return safePrefix;
    if (/^wt_[a-f0-9]{12}$/i.test(suffix)) return `${safePrefix}::${suffix}`;
    if (looksLikeHostPath(suffix) || /[\\/:]/.test(suffix)) {
      return `${safePrefix}::wt_${sha12(suffix)}`;
    }
    return `${safePrefix}::${redactSecrets(suffix)}`;
  }
  if (looksLikeHostPath(s) || /[\\/:]/.test(s)) {
    return `wt_${sha12(s)}`;
  }
  return redactSecrets(s);
}

/** 净化外部 PR / Issue URL：剥离 userinfo 与敏感查询参数，并执行脱敏 */
export function sanitizeExternalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.username = "";
    u.password = "";
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) u.searchParams.delete(key);
    }
    if (u.hash && redactSecrets(u.hash) !== u.hash) u.hash = "";
    return redactSecrets(u.toString());
  } catch {
    return null;
  }
}

function execFileAsync(bin, args, timeoutMs = DEFAULT_ENV_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, code: err.code ?? "ERR", stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: err.message });
        return;
      }
      resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export async function collectLocalGitInfo(repoPath, deps = {}) {
  const exec = deps.exec ?? execFileAsync;
  const exists = deps.exists ?? ((p) => fs.existsSync(p));
  if (!repoPath || !exists(repoPath)) {
    return { remotes: [], currentBranch: null, defaultBranch: null, recentCommits: [] };
  }

  const [remRes, branchRes, headRes, logRes] = await Promise.all([
    exec("git", ["-C", repoPath, "remote", "-v"], 5_000),
    exec("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], 5_000),
    exec("git", ["-C", repoPath, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 5_000),
    exec("git", ["-C", repoPath, "log", "-n", "15", "--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%aI"], 5_000),
  ]);

  const remotes = [];
  const seenRemote = new Set();
  if (remRes.ok) {
    for (const line of remRes.stdout.split(/\r?\n/)) {
      const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
      if (!m || m[3] !== "fetch" || seenRemote.has(m[1])) continue;
      seenRemote.add(m[1]);
      remotes.push(parseGitRemoteUrl(m[1], m[2]));
    }
  }

  const currentBranch = branchRes.ok && branchRes.stdout.trim() && branchRes.stdout.trim() !== "HEAD" ? branchRes.stdout.trim() : null;
  let defaultBranch = null;
  if (headRes.ok && headRes.stdout.trim()) {
    defaultBranch = headRes.stdout.trim().replace(/^origin\//, "");
  }

  const recentCommits = [];
  if (logRes.ok) {
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [sha, shortSha, message, author, committedAt] = line.split("\x1f");
      if (!sha) continue;
      recentCommits.push({
        sha: sha.trim(),
        shortSha: (shortSha || sha.slice(0, 7)).trim(),
        message: redactSecrets((message || "").trim()).slice(0, 500),
        author: (author || "").trim() || null,
        committedAt: (committedAt || "").trim() || null,
      });
    }
  }

  return { remotes, currentBranch, defaultBranch, recentCommits };
}

// ── 4. 会话轮次折叠（去噪防膨胀 + 强脱敏） ──

function sha24(str) {
  return createHash("sha256").update(str, "utf8").digest("hex").slice(0, 24);
}

/**
 * 把 `orca agent read --json` 的原始 entries 折叠为紧凑结构：
 * - 保留完整 User / Assistant Markdown 对话正文并执行 redactSecrets；
 * - 连续的 `{ kind: "tool", name, state }` 折叠为单个轻量 `tool_group` 摘要芯片，不上传原始工具大输出。
 */
export function collapseEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  const out = [];
  let seq = 0;
  let pendingTools = null;

  const flushTools = () => {
    if (!pendingTools) return;
    const tools = [...pendingTools.map.values()];
    const payload = redactSecrets(JSON.stringify({ count: pendingTools.count, tools }));
    out.push({
      seq,
      fingerprint: sha24(`${seq}:tool_group:assistant:${payload}`),
      kind: "tool_group",
      role: "assistant",
      content: payload,
      occurredAt: pendingTools.occurredAt,
    });
    seq++;
    pendingTools = null;
  };

  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "tool") {
      const name = redactSecrets(String(item.name || "tool")).slice(0, 80);
      const state = String(item.state || "completed").toLowerCase();
      if (!pendingTools) pendingTools = { count: 0, map: new Map(), occurredAt: item.timestamp ?? item.occurredAt ?? null };
      pendingTools.count++;
      let entry = pendingTools.map.get(name);
      if (!entry) {
        entry = { name, count: 0, completed: 0, running: 0, failed: 0 };
        pendingTools.map.set(name, entry);
      }
      entry.count++;
      if (state === "running" || state === "pending") entry.running++;
      else if (state === "failed" || state === "error") entry.failed++;
      else entry.completed++;
      continue;
    }

    if (item.kind === "message" || typeof item.text === "string" || typeof item.content === "string") {
      flushTools();
      const role = item.role === "user" ? "user" : "assistant";
      const rawText = typeof item.text === "string" ? item.text : typeof item.content === "string" ? item.content : "";
      const clean = redactSecrets(rawText).slice(0, 100_000);
      if (!clean.trim()) continue;
      out.push({
        seq,
        fingerprint: sha24(`${seq}:message:${role}:${clean}`),
        kind: "message",
        role,
        content: clean,
        occurredAt: typeof item.timestamp === "string" ? item.timestamp : typeof item.occurredAt === "string" ? item.occurredAt : null,
      });
      seq++;
    }
  }
  flushTools();
  return out;
}

// ── 5. Orca CLI JSON 采集器 ──

function parseOrcaJson(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && typeof parsed === "object") {
      if (parsed.ok === false) return { ok: false, error: parsed.error?.message || "Orca CLI error" };
      return { ok: true, result: parsed.result ?? parsed };
    }
  } catch {
    // ignore
  }
  return { ok: false, error: "无法解析 Orca JSON 输出" };
}

function normalizeSessionState(raw) {
  const s = String(raw || "waiting").toLowerCase();
  if (s === "working" || s === "running" || s === "active") return "working";
  if (s === "blocked" || s === "needs_you" || s === "needs_input") return "blocked";
  if (s === "done" || s === "completed" || s === "idle") return "done";
  if (s === "closed" || s === "archived") return "closed";
  return "waiting";
}

function toIsoTime(v) {
  if (!v) return null;
  if (typeof v === "number") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeSecureJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const content = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore
    }
  }
}

/**
 * 从本机 Orca 及在线 paired servers 采集完整结构化同步数据，并在返回前完成全部本地脱敏。
 */
export async function collectFromOrca(options = {}, deps = {}) {
  const orcaBin = options.orcaBin || resolveOrcaBin(deps.env ?? process.env, deps.platform ?? process.platform);
  const exec = deps.exec ?? execFileAsync;
  const gitCollector = deps.collectLocalGitInfo ?? collectLocalGitInfo;
  const stateCache = options.stateCache ?? {};
  const nextCache = { ...stateCache };
  const timeoutMs = options.envTimeoutMs ?? DEFAULT_ENV_TIMEOUT_MS;

  const runOrca = async (args, t = timeoutMs) => {
    const res = await exec(orcaBin, args, t);
    if (!res.ok) return { ok: false, error: res.error || res.stderr || "exec failed" };
    return parseOrcaJson(res.stdout);
  };

  // 1. 发现主机列表
  const hostListRes = await runOrca(["host", "list", "--json"]);
  const rawHosts =
    hostListRes.ok && Array.isArray(hostListRes.result?.hosts)
      ? hostListRes.result.hosts
      : [{ kind: "local", id: "local", name: os.hostname(), machineName: os.hostname(), platform: process.platform }];

  const hosts = [];

  for (const rawHost of rawHosts) {
    const kind = rawHost.kind === "environment" ? "environment" : "local";
    const orcaHostId = String(rawHost.id || (kind === "local" ? "local" : rawHost.name || "env"));
    const displayName =
      kind === "local"
        ? String(rawHost.machineName || os.hostname() || rawHost.name || "local")
        : String(rawHost.name || rawHost.machineName || orcaHostId);
    const envArgs = kind === "local" ? ["--environment", "local"] : ["--environment", String(rawHost.name || orcaHostId)];

    // 探测该主机可达性：先查 agent installed
    const installedRes = await runOrca(["agent", "installed", ...envArgs, "--json"], timeoutMs);
    if (!installedRes.ok && kind === "environment") {
      hosts.push({
        orcaHostId,
        name: displayName,
        kind,
        platform: rawHost.platform ?? null,
        online: false,
        agents: [],
        repos: [],
        bots: [],
        sessions: [],
      });
      continue;
    }

    const installedAgents = Array.isArray(installedRes.result?.agents) ? installedRes.result.agents : [];
    const agents = [];
    for (const a of installedAgents) {
      if (!a?.id) continue;
      const mRes = await runOrca(["agent", "models", "--agent", String(a.id), ...envArgs, "--json"], timeoutMs);
      const rawModels = mRes.ok && Array.isArray(mRes.result?.models) ? mRes.result.models : [];
      agents.push({
        id: String(a.id),
        name: typeof a.name === "string" ? a.name : null,
        isDefault: a.default === true,
        models: rawModels.slice(0, 500).map((m) => ({
          id: String(m.id),
          label: typeof m.label === "string" ? m.label : String(m.id),
          description: typeof m.description === "string" ? m.description.slice(0, 1000) : null,
          isDefault: m.isDefault === true,
          efforts: Array.isArray(m.efforts)
            ? m.efforts.map((e) => (typeof e === "string" ? e : { value: String(e.value), label: e.label ? String(e.label) : undefined }))
            : [],
          defaultEffort: typeof m.defaultEffort === "string" ? m.defaultEffort : null,
        })),
      });
    }

    // 并行采集仓库、工作区、Bots、Agent 会话列表
    const [setupsRes, repoListRes, wtRes, botListRes, agentListRes] = await Promise.all([
      runOrca(["project", "setups", ...envArgs, "--json"], timeoutMs),
      runOrca(["repo", "list", ...envArgs, "--json"], timeoutMs),
      runOrca(["worktree", "ps", "--since", "14d", ...envArgs, "--json"], timeoutMs),
      runOrca(["bot", "list", ...envArgs, "--json"], timeoutMs),
      runOrca(["agent", "list", ...envArgs, "--json"], timeoutMs),
    ]);

    // 汇总 Worktrees（按 repoId 分组）
    const worktreesByRepo = new Map();
    const rawWorktrees = wtRes.ok && Array.isArray(wtRes.result?.worktrees) ? wtRes.result.worktrees : [];
    for (const wt of rawWorktrees) {
      if (wt.isArchived) continue;
      const rid = String(wt.repoId || "");
      if (!rid) continue;
      const list = worktreesByRepo.get(rid) ?? [];
      const activeAgent = Array.isArray(wt.agents) && wt.agents.length > 0 ? wt.agents[0] : null;
      const linkedPr = wt.linkedPR
        ? {
            title: typeof wt.linkedPR.title === "string" ? redactSecrets(wt.linkedPR.title) : null,
            url: sanitizeExternalUrl(wt.linkedPR.url),
            number: typeof wt.linkedPR.number === "number" ? wt.linkedPR.number : null,
            state: typeof wt.linkedPR.state === "string" ? redactSecrets(wt.linkedPR.state) : null,
          }
        : wt.linkedGitLabMR
          ? {
              title: typeof wt.linkedGitLabMR.title === "string" ? redactSecrets(wt.linkedGitLabMR.title) : null,
              url: sanitizeExternalUrl(wt.linkedGitLabMR.url),
              number: typeof wt.linkedGitLabMR.iid === "number" ? wt.linkedGitLabMR.iid : null,
              state: typeof wt.linkedGitLabMR.state === "string" ? redactSecrets(wt.linkedGitLabMR.state) : null,
            }
          : null;
      const linkedIssue = wt.linkedIssue
        ? {
            title: typeof wt.linkedIssue.title === "string" ? redactSecrets(wt.linkedIssue.title) : null,
            url: sanitizeExternalUrl(wt.linkedIssue.url),
            number: wt.linkedIssue.number ?? null,
          }
        : wt.linkedLinearIssue
          ? {
              title: typeof wt.linkedLinearIssue.title === "string" ? redactSecrets(wt.linkedLinearIssue.title) : null,
              url: sanitizeExternalUrl(wt.linkedLinearIssue.url),
              number: wt.linkedLinearIssue.identifier ?? null,
            }
          : null;

      const rawWtName = String(wt.displayName || (wt.path ? path.basename(String(wt.path)) : "workspace"));
      const cleanWtName = looksLikeHostPath(rawWtName)
        ? redactSecrets(rawWtName.split(/[\\/]+/).filter(Boolean).pop() || "workspace")
        : redactSecrets(rawWtName);
      const rawWtBranch = typeof wt.branch === "string" ? wt.branch.replace(/^refs\/heads\//, "") : null;
      const cleanWtBranch = rawWtBranch && !looksLikeHostPath(rawWtBranch) ? redactSecrets(rawWtBranch) : null;

      list.push({
        worktreeId: sanitizeWorktreeId(wt.instanceId || wt.worktreeId || ""),
        name: cleanWtName,
        branch: cleanWtBranch,
        isMain: wt.isMainWorktree === true,
        state: String(activeAgent?.state || wt.sidebarStatus || wt.status || "idle"),
        agent: typeof activeAgent?.agent === "string" ? redactSecrets(activeAgent.agent) : null,
        linkedPr,
        linkedIssue,
        lastActivityAt: toIsoTime(wt.lastActivityAt),
      });
      worktreesByRepo.set(rid, list);
    }

    // 合并 project setups 与 repo list
    const repoMap = new Map();
    const rawSetups = setupsRes.ok && Array.isArray(setupsRes.result?.setups) ? setupsRes.result.setups : [];
    for (const s of rawSetups) {
      const rid = String(s.repoId || s.id || "");
      if (!rid) continue;
      repoMap.set(rid, {
        orcaRepoId: rid,
        orcaProjectId: typeof s.projectId === "string" ? s.projectId : null,
        displayName: String(s.displayName || (s.path ? path.basename(String(s.path)) : rid)),
        localPath: typeof s.path === "string" ? s.path : null,
        kind: s.kind === "folder" ? "folder" : "git",
        remotes: [],
      });
    }
    const rawRepos = repoListRes.ok && Array.isArray(repoListRes.result?.repos) ? repoListRes.result.repos : [];
    for (const r of rawRepos) {
      const rid = String(r.id || "");
      if (!rid) continue;
      const existing = repoMap.get(rid) ?? {
        orcaRepoId: rid,
        orcaProjectId: null,
        displayName: String(r.displayName || (r.path ? path.basename(String(r.path)) : rid)),
        localPath: typeof r.path === "string" ? r.path : null,
        kind: r.kind === "folder" ? "folder" : "git",
        remotes: [],
      };
      if (r.gitRemoteIdentity?.remoteUrl) {
        existing.remotes.push(parseGitRemoteUrl(r.gitRemoteIdentity.remoteName || "origin", r.gitRemoteIdentity.remoteUrl));
      }
      if (!existing.localPath && typeof r.path === "string") existing.localPath = r.path;
      repoMap.set(rid, existing);
    }

    const repos = [];
    for (const repo of repoMap.values()) {
      let gitInfo = { remotes: [], currentBranch: null, defaultBranch: null, recentCommits: [] };
      if (kind === "local" && repo.kind === "git" && repo.localPath) {
        gitInfo = await gitCollector(repo.localPath, { exec });
      }
      const mergedRemotes = [...gitInfo.remotes];
      for (const rem of repo.remotes) {
        if (!mergedRemotes.some((x) => x.url === rem.url || x.name === rem.name)) mergedRemotes.push(rem);
      }
      const wts = worktreesByRepo.get(repo.orcaRepoId) ?? [];
      const mainWt = wts.find((w) => w.isMain);
      repos.push({
        orcaRepoId: repo.orcaRepoId,
        orcaProjectId: repo.orcaProjectId,
        displayName: repo.displayName,
        localPath: repo.localPath,
        kind: repo.kind,
        remotes: mergedRemotes,
        currentBranch: gitInfo.currentBranch ?? mainWt?.branch ?? wts[0]?.branch ?? null,
        defaultBranch: gitInfo.defaultBranch ?? null,
        recentCommits: gitInfo.recentCommits,
        worktrees: wts,
      });
    }

    // Bots & Bot Items & Bot Chats
    const rawBots = botListRes.ok && Array.isArray(botListRes.result?.bots) ? botListRes.result.bots : [];
    const bots = [];
    const sessionCandidates = new Map();

    for (const b of rawBots) {
      // 如果 bot 属于另一个远端 server，且当前正在采集 local，归属给对应 environment 主机（避免重复采集）
      if (kind === "local" && b.server?.name && rawHosts.some((h) => h.kind === "environment" && h.name === b.server.name)) {
        continue;
      }
      const botName = String(b.name || b.id || "Bot");
      const botEnvArgs = b.server?.name ? ["--environment", String(b.server.name)] : envArgs;

      const [chatsRes, itemsRes] = await Promise.all([
        runOrca(["bot", "chats", "--bot", botName, "--all", ...botEnvArgs, "--json"], timeoutMs),
        runOrca(["bot", "item", "list", "--bot", botName, ...botEnvArgs, "--json"], timeoutMs),
      ]);

      const rawChats = chatsRes.ok && Array.isArray(chatsRes.result?.chats) ? chatsRes.result.chats : [];
      const rawItems = itemsRes.ok && Array.isArray(itemsRes.result?.items) ? itemsRes.result.items : [];

      const activeItems = rawItems
        .filter((it) => it && it.status !== "closed")
        .slice(0, 50)
        .map((it) => {
          const q = it.question && typeof it.question === "object" ? it.question : null;
          return {
            uid: String(it.uid || ""),
            number: typeof it.number === "number" ? it.number : null,
            title: redactSecrets(String(it.title || "未命名事项")).slice(0, 300),
            status: String(it.status || "in_progress"),
            gist: q?.gist ? redactSecrets(String(q.gist)).slice(0, 1000) : null,
            questionText: q?.text ? redactSecrets(String(q.text)).slice(0, 4000) : null,
            decisions: Array.isArray(q?.decisions)
              ? q.decisions.slice(0, 12).map((d) => ({
                  label: redactSecrets(String(d.label || d.title || "")).slice(0, 200),
                  description: d.description ? redactSecrets(String(d.description)).slice(0, 600) : null,
                  recommended: d.recommended === true,
                }))
              : [],
            updatedAt: toIsoTime(it.updatedAt || it.lastActivityAt),
          };
        });

      const orcaBotId = String(b.id || botName);
      bots.push({
        orcaBotId,
        name: botName,
        agent: typeof b.agent === "string" ? b.agent : null,
        specialty: b.specialty ? redactSecrets(String(b.specialty)).slice(0, 1000) : null,
        paused: b.paused === true,
        chatCount: rawChats.length,
        activeItems,
      });

      for (const ch of rawChats) {
        const sid = String(ch.id || "");
        if (!sid) continue;
        const lastIso = toIsoTime(ch.lastActivityAt) || new Date().toISOString();
        sessionCandidates.set(sid, {
          orcaSessionId: sid,
          sessionKind: "bot_chat",
          orcaBotId,
          orcaRepoId: null,
          worktreeName: null,
          branch: null,
          agent: typeof b.agent === "string" ? b.agent : null,
          title: redactSecrets(String(ch.title || `${botName} 对话`)).slice(0, 300),
          state: ch.closed ? "closed" : "waiting",
          isHomeChat: ch.home === true,
          lastAsked: ch.lastAsked ? redactSecrets(String(ch.lastAsked)).slice(0, 2000) : null,
          lastSaid: ch.lastSaid ? redactSecrets(String(ch.lastSaid)).slice(0, 2000) : null,
          lastActivityAt: lastIso,
          readEnvArgs: botEnvArgs,
          dispatchId: null,
        });
      }
    }

    // 工作区 Agent 会话
    const rawAgents = agentListRes.ok && Array.isArray(agentListRes.result?.agents) ? agentListRes.result.agents : [];
    for (const ag of rawAgents) {
      const sid = ag.orcaSessionId ? String(ag.orcaSessionId) : null;
      if (!sid) continue;
      const existing = sessionCandidates.get(sid);
      const repoIdFromWt = typeof ag.worktreeId === "string" && ag.worktreeId.includes("::") ? ag.worktreeId.split("::")[0] : null;
      const lastIso = toIsoTime(ag.updatedAt) || existing?.lastActivityAt || new Date().toISOString();
      const state = normalizeSessionState(ag.state);
      const dispatchId = typeof ag.dispatchId === "string" ? ag.dispatchId : null;
      if (existing) {
        existing.state = state;
        if (!existing.orcaRepoId && repoIdFromWt) existing.orcaRepoId = repoIdFromWt;
        if (!existing.worktreeName && ag.workspace) existing.worktreeName = String(ag.workspace);
        if (lastIso > existing.lastActivityAt) existing.lastActivityAt = lastIso;
      } else {
        sessionCandidates.set(sid, {
          orcaSessionId: sid,
          sessionKind: dispatchId ? "worker_dispatch" : "workspace_agent",
          orcaBotId: null,
          orcaRepoId: repoIdFromWt,
          worktreeName: typeof ag.workspace === "string" ? ag.workspace : null,
          branch: typeof ag.branch === "string" ? ag.branch.replace(/^refs\/heads\//, "") : null,
          agent: typeof ag.agent === "string" ? ag.agent : null,
          title: redactSecrets(String(ag.title || ag.repo || "工作区会话")).slice(0, 300),
          state,
          isHomeChat: false,
          lastAsked: null,
          lastSaid: ag.lastAssistantMessage ? redactSecrets(String(ag.lastAssistantMessage)).slice(0, 2000) : null,
          lastActivityAt: lastIso,
          readEnvArgs: envArgs,
          dispatchId,
        });
      }
    }

    // 增量拉取发生变化的会话正文（orca agent read orca_session_id:<id> --limit 100 --json）
    const sessions = [];
    for (const s of sessionCandidates.values()) {
      const cacheKey = `${orcaHostId}:${s.orcaSessionId}`;
      const stamp = `${s.lastActivityAt}|${s.state}`;
      const changed = stateCache[cacheKey] !== stamp;
      /** @type {Record<string, any>} */
      const record = {
        orcaSessionId: s.orcaSessionId,
        sessionKind: s.sessionKind,
        orcaBotId: s.orcaBotId,
        orcaRepoId: s.orcaRepoId,
        worktreeName: s.worktreeName,
        branch: s.branch,
        agent: s.agent,
        title: s.title,
        state: s.state,
        isHomeChat: s.isHomeChat,
        lastAsked: s.lastAsked,
        lastSaid: s.lastSaid,
        lastActivityAt: s.lastActivityAt,
      };

      if (changed) {
        let readRes = await runOrca(["agent", "read", `orca_session_id:${s.orcaSessionId}`, "--limit", "100", ...s.readEnvArgs, "--json"], timeoutMs);
        if (!readRes.ok && s.dispatchId) {
          readRes = await runOrca(
            ["orchestration", "worker-read", "--dispatch", s.dispatchId, "--source", "transcript", "--limit", "100", ...s.readEnvArgs, "--json"],
            timeoutMs,
          );
        }
        if (readRes.ok && Array.isArray(readRes.result?.entries)) {
          record.entries = collapseEntries(readRes.result.entries);
          record.messageCount = record.entries.filter((e) => e.kind === "message").length;
          if (readRes.result.state) record.state = normalizeSessionState(readRes.result.state);
        }
        nextCache[cacheKey] = stamp;
      }

      sessions.push(record);
    }

    hosts.push({
      orcaHostId,
      name: displayName,
      kind,
      platform: rawHost.platform ?? (kind === "local" ? process.platform : null),
      online: true,
      agents,
      repos,
      bots,
      sessions,
    });
  }

  return {
    payload: {
      bridgeVersion: BRIDGE_VERSION,
      platform: deps.platform ?? process.platform,
      syncedAt: new Date().toISOString(),
      hosts,
    },
    nextCache,
  };
}

// ── 6. HTTP 通信 ──

async function postJson(endpoint, body, { token = null, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {}) {
  const headers = { "Content-Type": "application/json", "User-Agent": USER_AGENT };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const code = e?.cause?.code || (e?.name === "TimeoutError" ? "超时" : e?.message || "网络错误");
    return { ok: false, status: 0, error: `无法连接 ${endpoint}（${code}）` };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // ignore
  }
  if (!res.ok) return { ok: false, status: res.status, error: data?.error || `HTTP ${res.status}`, code: data?.code };
  return { ok: true, status: res.status, data };
}

export async function runPair(opts, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + "\n"));
  const err = io.stderr ?? ((s) => process.stderr.write(s + "\n"));
  const nodeName = opts.name || os.hostname() || "Orca 节点";

  out(`[OA Orca Bridge] 正在向 ${opts.url} 配对节点「${nodeName}」…`);
  const res = await postJson(
    `${opts.url}/api/orca/bridge/pair`,
    { code: opts.code, nodeName, platform: process.platform, bridgeVersion: BRIDGE_VERSION },
    { fetchImpl: io.fetchImpl },
  );
  if (!res.ok) {
    err(`[OA Orca Bridge] 配对失败（HTTP ${res.status || "NET"}）：${res.error}`);
    return 2;
  }

  const cfg = {
    url: opts.url,
    nodeId: res.data.nodeId,
    nodeName: res.data.nodeName,
    token: res.data.token,
    tokenPrefix: res.data.tokenPrefix,
    pairedAt: res.data.pairedAt,
  };
  writeSecureJson(opts.configPath, cfg);
  out(`[OA Orca Bridge] 配对成功！凭据已安全保存至 ${opts.configPath}（0600，前缀 ${cfg.tokenPrefix}…）`);

  if (opts.noSync) return 0;
  return runSync(opts, io);
}

export async function runSync(opts, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + "\n"));
  const err = io.stderr ?? ((s) => process.stderr.write(s + "\n"));
  const cfg = readJsonFileSafe(opts.configPath);
  if (!opts.dryRun && (!cfg?.url || !cfg?.token)) {
    err(`[OA Orca Bridge] 未找到已配对配置（${opts.configPath}），请先运行 --pair --url <OA地址> --code <配对码>`);
    return 1;
  }

  const stateFile = statePathForConfig(opts.configPath);
  const prevCache = readJsonFileSafe(stateFile) || {};
  const orcaBin = resolveOrcaBin(io.env ?? process.env, io.platform ?? process.platform, opts.orcaBin);

  const started = Date.now();
  const { payload, nextCache } = await collectFromOrca(
    { orcaBin, stateCache: opts.dryRun ? {} : prevCache },
    { exec: io.exec, collectLocalGitInfo: io.collectLocalGitInfo, env: io.env, platform: io.platform },
  );

  const hostCount = payload.hosts.length;
  const repoCount = payload.hosts.reduce((s, h) => s + h.repos.length, 0);
  const botCount = payload.hosts.reduce((s, h) => s + h.bots.length, 0);
  const sessionCount = payload.hosts.reduce((s, h) => s + h.sessions.length, 0);
  const entryCount = payload.hosts.reduce((s, h) => s + h.sessions.reduce((x, se) => x + (se.entries?.length ?? 0), 0), 0);

  out(
    `[OA Orca Bridge] 采集完成：${hostCount} 台主机，${repoCount} 个仓库，${botCount} 个专职 Bot，${sessionCount} 个会话（含增量轮次 ${entryCount} 条）`,
  );

  if (opts.dryRun) {
    out(`[OA Orca Bridge] [dry-run] 未上传，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return 0;
  }

  const res = await postJson(`${cfg.url}/api/orca/bridge/sync`, payload, { token: cfg.token, fetchImpl: io.fetchImpl });
  if (!res.ok) {
    err(`[OA Orca Bridge] 同步失败（HTTP ${res.status || "NET"}）：${res.error}`);
    return 3;
  }

  writeSecureJson(stateFile, nextCache);
  writeSecureJson(opts.configPath, { ...cfg, lastSyncedAt: res.data?.syncedAt || new Date().toISOString() });
  out(
    `[OA Orca Bridge] 同步成功（${((Date.now() - started) / 1000).toFixed(1)}s）：主机 ${res.data?.hostsUpserted ?? hostCount} · 仓库 ${res.data?.reposUpserted ?? repoCount} · Bot ${res.data?.botsUpserted ?? botCount} · 会话 ${res.data?.sessionsUpserted ?? sessionCount}`,
  );
  return 0;
}

export function runStatus(opts, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + "\n"));
  const cfg = readJsonFileSafe(opts.configPath);
  if (!cfg) {
    out(`[OA Orca Bridge] 尚未配对（配置文件不存在：${opts.configPath}）`);
    return 0;
  }
  const state = readJsonFileSafe(statePathForConfig(opts.configPath)) || {};
  out(`[OA Orca Bridge] 节点状态：`);
  out(`  · 节点名称：${cfg.nodeName || "—"} (${cfg.nodeId || "—"})`);
  out(`  · OA 地址：${cfg.url || "—"}`);
  out(`  · 同步凭据：${cfg.tokenPrefix || "oa_orca_••••"}…（已脱敏）`);
  out(`  · 配对时间：${cfg.pairedAt || "—"}`);
  out(`  · 最近同步：${cfg.lastSyncedAt || "尚未同步"}`);
  out(`  · 增量缓存会话数：${Object.keys(state).length}`);
  return 0;
}

export async function runWatch(opts, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + "\n"));
  const syncFn = io.sync ?? runSync;
  const signalTarget = io.signals ?? process;
  out(`[OA Orca Bridge] 启动守护同步模式，每 ${opts.intervalSec} 秒增量同步一次（Ctrl+C 退出）`);
  let stopped = false;
  let timer = null;
  let wakeSleep = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (wakeSleep) {
      const resolve = wakeSleep;
      wakeSleep = null;
      resolve();
    }
    out("[OA Orca Bridge] 已停止守护进程");
  };
  signalTarget.on("SIGINT", stop);
  signalTarget.on("SIGTERM", stop);

  try {
    while (!stopped) {
      await syncFn(opts, io);
      if (stopped) break;
      await new Promise((resolve) => {
        wakeSleep = resolve;
        timer = setTimeout(() => {
          timer = null;
          wakeSleep = null;
          resolve();
        }, opts.intervalSec * 1000);
      });
    }
  } finally {
    signalTarget.off?.("SIGINT", stop);
    signalTarget.off?.("SIGTERM", stop);
  }
  return 0;
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + "\n"));
  const err = io.stderr ?? ((s) => process.stderr.write(s + "\n"));
  let opts;
  try {
    opts = parseArgs(argv, io.env ?? process.env);
  } catch (e) {
    if (!(e instanceof BridgeUsageError)) throw e;
    err(`[OA Orca Bridge] ${e.message}`);
    err(HELP);
    return 1;
  }
  if (opts.help) {
    out(HELP);
    return 0;
  }
  if (opts.mode === "status") return runStatus(opts, io);
  if (opts.mode === "pair") return runPair(opts, io);
  if (opts.mode === "watch") return runWatch(opts, io);
  return runSync(opts, io);
}

/** 符号链接感知的入口判定：macOS /tmp -> /private/tmp 等软链路径下依然正常执行 */
export function isCliEntrypoint(argv1 = process.argv[1], metaUrl = import.meta.url) {
  if (!argv1) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  try {
    return real(argv1) === real(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(path.resolve(argv1)).href === metaUrl;
  }
}

if (isCliEntrypoint()) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`[OA Orca Bridge] 意外错误：${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
