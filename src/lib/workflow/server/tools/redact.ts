/**
 * 遮住工具返回内容里的凭据。凭据本应登记在连接里，但草稿允许把它写进请求头、参数或文字，这里兜底。
 * 按名称与常见格式识别，没有特征的明文认不出来；节点引用的连接、服务的地址与密钥另由 known 逐字替换。
 * 宁可多遮：被遮住的内容不能经补丁写回去（patch-draft.ts）。
 */
import { isRecord } from "../nodes/value";

export const HIDDEN = "[已隐藏]";

const CREDENTIAL_NAME = /^(?:authorization|cookie|token|pwd)$|api[-_]?key|secret|passw(?:or)?d|credential|private[-_]?key|(?:access|auth|refresh|session)[-_]?token|密码|密钥|口令|令牌/i;
/** 只引用上游的值，没有写死内容 */
const REFERENCE = /^(?:(?:bearer|basic|token)\s+)?\{\{[^'"{}]*\}\}$|^(?:nodes|loops|inputs)\.[^'"]*$/i;

const NAME = String.raw`(?:[\w-]{0,40}(?:api[-_]?key|secret|passw(?:or)?d|credential|private[-_]?key|(?:access|auth|refresh|session)[-_]?token)[\w-]{0,40}|\b(?:token|pwd))`;
const PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:(?!-----(?:BEGIN|END))[\s\S])*(?:-----END [A-Z ]{0,40}PRIVATE KEY-----)?/g,
  // 地址里的账号密码
  /(?<=:\/\/)[^\s/@]{1,500}(?=@)/g,
  /(?<=\b(?:bearer|basic)\s{1,5})(?=[^\s"']{0,200}\d|[^\s"']{16})[A-Za-z0-9._~+/=-]{8,}/gi,
  // 各家密钥的固定前缀，以及 JWT
  /\b(?:(?:sk|pk|rk)[-_][\w-]{12,}|gh[a-z]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|A[KS]IA[A-Z0-9]{16}|AIza[\w-]{20,}|oas_[\w-]{8,}|eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]+)?)/g,
];
/** 「名称 = 值」「"名称": "值"」 */
const ASSIGNED: readonly RegExp[] = [
  /(\b(?:authorization|cookie)["']?\s{0,5}[:=]\s{0,5}["']?)([^\n"']+)/gi,
  new RegExp(String.raw`(${NAME}["']?\s{0,5}[:=]\s{0,5})("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s"'&,;(){}<>[\]]+(?![^\s"'&,;){}<>[\]]))`, "gi"),
  /((?:密码|密钥|口令|令牌)\s{0,5}[:：=]\s{0,5})([\x21-\x7e]{4,})/g,
];

const isReference = (value: string) => REFERENCE.test(value.trim());

function hideAssigned(all: string, name: string, value: string): string {
  const quote = /^["']/.exec(value)?.[0] ?? "";
  const inner = quote ? value.slice(1, -1) : value;
  return !inner || inner.includes(HIDDEN) || isReference(inner) ? all : `${name}${quote}${HIDDEN}${quote}`;
}

/** known：已知的密钥与地址，不论出现在哪里都换掉 */
export function redactText(text: string, known: readonly string[] = []): string {
  let out = known.reduce((t, s) => t.replaceAll(s, HIDDEN), text);
  for (const pattern of PATTERNS) out = out.replace(pattern, HIDDEN);
  for (const pattern of ASSIGNED) out = out.replace(pattern, hideAssigned);
  return out;
}

const hideValue = (value: unknown, known: readonly string[]) => (value === null || value === "" || typeof value === "boolean" || (typeof value === "string" && isReference(value)) ? redact(value, known) : HIDDEN);

/** 逐层处理。{ key: "password", value } 与 { password: … } 两种写法都按名称遮住 */
export function redact<T>(value: T, known: readonly string[] = []): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactText(v, known);
    if (Array.isArray(v)) return v.map(walk);
    if (!isRecord(v)) return v;
    const named = typeof v.key === "string" && CREDENTIAL_NAME.test(v.key);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, CREDENTIAL_NAME.test(k) || (named && k === "value") ? hideValue(x, known) : walk(x)]));
  };
  return walk(value) as T;
}
