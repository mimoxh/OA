import { OrcaPluginError } from "../guard";

const INSTALLATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,199}$/;
const RESERVED = new Set(["local-installation", "local", "unknown", "null", "undefined", "none"]);

export function isValidInstallationId(v: unknown): v is string {
  if (typeof v !== "string" || !INSTALLATION_ID_RE.test(v)) return false;
  const lower = v.toLowerCase();
  return !RESERVED.has(lower) && !lower.startsWith("peer-view:") && !lower.startsWith("legacy-node:");
}

export function assertValidInstallationId(v: unknown): asserts v is string {
  if (!isValidInstallationId(v)) {
    throw new OrcaPluginError(400, "invalid_installation_id", "Orca installationId 缺失、格式不正确或是保留/服务端合成身份");
  }
}
