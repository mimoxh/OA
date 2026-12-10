const SENSITIVE_UNIX_ROOTS = ["/", "/etc", "/bin", "/sbin", "/usr", "/var", "/System", "/Library", "/private", "/dev", "/proc", "/boot"];

function hasControlOrWhitespace(value: string) {
  return /[\s\x00-\x1f\x7f]/.test(value);
}

export function validateCloneUrl(value: string): string | null {
  if (!value || value.length > 500) return "cloneUrl 长度不合法";
  if (value.startsWith("-")) return "cloneUrl 不能以短横线开头";
  if (hasControlOrWhitespace(value)) return "cloneUrl 不能包含空白或控制字符";
  if (/^(file|git):\/\//i.test(value) || /^ext::/i.test(value)) return "cloneUrl 协议不允许";
  if (/--upload-pack(?:=|\b)/i.test(value)) return "cloneUrl 不能包含 upload-pack 参数";
  if (/^https?:\/\/[^\s/]+/i.test(value) || /^ssh:\/\/[^\s/]+/i.test(value)) return null;
  if (/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:[^\s]+$/.test(value)) return null;
  return "cloneUrl 必须是 http(s)、ssh 或 scp-like 地址";
}

function isSensitiveWindowsRoot(normalized: string) {
  if (/^[a-z]:[\\/]?$/i.test(normalized)) return true;
  const lower = normalized.toLowerCase().replace(/\//g, "\\").replace(/[\\/]+$/, "");
  return lower === "c:\\windows" || lower.startsWith("c:\\windows\\") || lower === "c:\\program files" || lower.startsWith("c:\\program files\\") || lower === "c:\\program files (x86)" || lower.startsWith("c:\\program files (x86)\\");
}

export function validateCheckoutDestination(value: string): string | null {
  if (!value || value.length > 500) return "destination 长度不合法";
  if (value.includes("\0")) return "destination 不能包含 NUL";
  if (value.startsWith("-")) return "destination 不能以短横线开头";
  const segments = value.split(/[\\/]+/).filter(Boolean);
  if (segments.includes("..")) return "destination 不能包含 .. 路径段";
  const normalized = value.replace(/[\\/]+$/, "") || value;
  if (isSensitiveWindowsRoot(normalized)) return "destination 不能指向系统目录";
  if (!/^[a-z]:/i.test(normalized)) {
    const unix = normalized.replace(/\/+$/, "") || "/";
    if (SENSITIVE_UNIX_ROOTS.some((root) => unix === root || (root !== "/" && unix.startsWith(`${root}/`)))) {
      return "destination 不能指向系统目录";
    }
  }
  return null;
}
