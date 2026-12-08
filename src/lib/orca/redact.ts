/**
 * Orca 研发协同内容脱敏纯函数（前后端与桥接器保持同等覆盖范围，不依赖 next/* 或数据库）。
 * 桥接脚本在本地上传前先执行脱敏，服务端在入库前再做一次纵深防御脱敏。
 */

const REDACTED = "[REDACTED]";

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
