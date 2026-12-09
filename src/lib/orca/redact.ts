/**
 * Orca 研发协同内容脱敏、宿主机路径剥离与安全参数校验纯函数
 * （前后端与桥接器保持同等覆盖范围，不依赖 next/* 或数据库）。
 * 桥接脚本在本地上传前先执行脱敏与路径剥离，服务端在入库前及读取侧再做纵深防御净化。
 */

const REDACTED = "[REDACTED]";
const HOST_PATH_REDACTED = "[HOST_PATH]";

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

// 宿主机绝对路径精准剥离正则（绝不误伤站内相对路径 /docs/xxx、/pms/tasks/xxx 或 https:// URL）
const WORKTREE_COMPOSITE_PATH_RE =
  /([A-Za-z0-9._-]{2,80}::)(?:\/[^\s"'`<>)\]]+|[A-Za-z]:[\\/][^\s"'`<>)\]]+|\\\\[^\s"'`<>)\]]+)/g;
const UNIX_HOST_PATH_RE =
  /(?<![A-Za-z0-9_.:/-])\/(?:Users|home|private\/(?:tmp|var)|tmp|var\/(?:folders|log|tmp|lib|run)|etc|root|Volumes|opt|mnt|Applications|Library|srv)(?:\/[^\s"'`<>)\]]*)?/g;
const WIN_DRIVE_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'`<>)\]]+/g;
const WIN_UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'`<>)\]]+/g;
const TILDE_HOME_PATH_RE = /(?<![A-Za-z0-9._/-])~\/[^\s"'`<>)\]]+/g;

/**
 * 遮蔽文本中的常见密钥、私钥块、Bearer Token、平台 PAT、OA 凭证与 URL 查询串敏感参数。
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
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

export function redactOptional(input: string | null | undefined): string | null {
  if (input === null || input === undefined) return null;
  return redactSecrets(input);
}

/**
 * 剥离任意文本中的宿主机磁盘路径（macOS/Linux/Windows/UNC/复合 worktreeId），
 * 保留站内相对路由（/docs/xxx、/pms/tasks/xxx）与标准 https:// 外链不被误伤。
 */
export function stripHostPaths(input: string): string {
  if (!input) return input;
  return input
    .replace(WORKTREE_COMPOSITE_PATH_RE, `$1${HOST_PATH_REDACTED}`)
    .replace(UNIX_HOST_PATH_RE, HOST_PATH_REDACTED)
    .replace(WIN_DRIVE_PATH_RE, HOST_PATH_REDACTED)
    .replace(WIN_UNC_PATH_RE, HOST_PATH_REDACTED)
    .replace(TILDE_HOME_PATH_RE, HOST_PATH_REDACTED);
}

/** 统一纵深净化：密钥脱敏 + 宿主机路径剥离 */
export function sanitizeOrcaText(input: string): string {
  if (!input) return input;
  return stripHostPaths(redactSecrets(input));
}

export function sanitizeOrcaOptional(input: string | null | undefined): string | null {
  if (input === null || input === undefined) return null;
  return sanitizeOrcaText(input);
}

/** 递归净化任意 JSON 对象/数组/字符串中的敏感凭据与宿主机路径 */
export function sanitizeOrcaJsonValue(val: unknown): unknown {
  if (typeof val === "string") return sanitizeOrcaText(val);
  if (Array.isArray(val)) return val.map(sanitizeOrcaJsonValue);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = sanitizeOrcaJsonValue(v);
    }
    return out;
  }
  return val;
}


const FORBIDDEN_BRIDGE_PAYLOAD_KEYS = new Set(["prompt", "precheck", "webhookUrl", "email", "command", "pid", "processName", "path"]);

/** 递归删除 Bridge 上行严禁持久化的字段名（值再敏感也不入库，连键名都不保留）。 */
export function stripForbiddenBridgePayloadKeys<T>(val: T): T {
  if (Array.isArray(val)) return val.map((x) => stripForbiddenBridgePayloadKeys(x)) as T;
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (!FORBIDDEN_BRIDGE_PAYLOAD_KEYS.has(k)) out[k] = stripForbiddenBridgePayloadKeys(v);
    }
    return out as T;
  }
  return val;
}

// ── Blocker 1 防线：Git 分支名、安全标识符与 PR 编号严格校验 ──

const SAFE_GIT_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SAFE_PR_NUMBER_RE = /^[1-9]\d{0,9}$/;
const CONTROL_OR_SPACE_RE = /[\s\x00-\x1f\x7f\\]/;

/** 严格校验 Git 分支名，彻底阻断 --upload-pack 等选项注入与非法 ref 路径 */
export function isSafeGitBranchName(raw: string | null | undefined): raw is string {
  if (typeof raw !== "string") return false;
  if (!SAFE_GIT_BRANCH_RE.test(raw)) return false;
  if (raw.startsWith("-")) return false;
  if (CONTROL_OR_SPACE_RE.test(raw)) return false;
  if (raw.includes("..") || raw.includes("@{") || raw.includes("//")) return false;
  if (raw.endsWith("/") || raw.endsWith(".") || raw.endsWith(".lock")) return false;
  if (raw.includes("/.") || raw.includes(".lock/")) return false;
  return true;
}

export function assertSafeGitBranchName(raw: string | null | undefined, label = "分支名"): string {
  const trimmed = typeof raw === "string" ? raw.trim().replace(/^refs\/heads\//, "") : "";
  if (!isSafeGitBranchName(trimmed)) {
    throw new Error(`${label}格式不合法：仅允许字母、数字、._/-，禁止前导 -、..、@{、//、.lock、反斜杠或空白字符`);
  }
  return trimmed;
}

/** 严格校验 Orca/Git 标识符（orcaRepoId / orcaBotId / orcaSessionId / remoteDispatchId / botAgent 等） */
export function isSafeOrcaIdentifier(raw: string | null | undefined): raw is string {
  if (typeof raw !== "string") return false;
  if (!SAFE_IDENTIFIER_RE.test(raw)) return false;
  if (raw.startsWith("-")) return false;
  if (CONTROL_OR_SPACE_RE.test(raw)) return false;
  if (raw.includes("..") || raw.includes("//")) return false;
  return true;
}

export function assertSafeOrcaIdentifier(raw: string | null | undefined, label = "标识符"): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!isSafeOrcaIdentifier(trimmed)) {
    throw new Error(`${label}格式不合法，禁止前导 -、路径穿越、空白或控制字符`);
  }
  return trimmed;
}

export function isSafeRemoteName(raw: string | null | undefined): raw is string {
  if (typeof raw !== "string") return false;
  return SAFE_REMOTE_NAME_RE.test(raw) && !raw.startsWith("-") && !raw.includes("..");
}

export function isSafePrNumber(raw: unknown): raw is number {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 1 && raw <= 9_999_999_999 && SAFE_PR_NUMBER_RE.test(String(raw));
  }
  return false;
}
