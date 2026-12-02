import { decryptSecret, encryptSecret } from "@/lib/im/webhook-crypto";

/** API Key 以 AES-256-GCM 密文保存（密钥由 AUTH_SECRET 派生），明文只在发起请求时解密，永不返回前端或写日志 */
export function encryptApiKey(plain: string): string {
  return encryptSecret(plain);
}

export function decryptApiKey(cipher: string | null | undefined): string | null {
  return cipher ? decryptSecret(cipher) : null;
}

export function maskApiKey(plain: string | null | undefined): string | null {
  if (!plain) return null;
  return plain.length > 8 ? `已配置 (••••${plain.slice(-4)})` : "已配置 (••••)";
}

/** 页面展示用：解密后只保留末 4 位；无法解密（AUTH_SECRET 变更）时提示重新填写 */
export function maskStoredApiKey(cipher: string | null | undefined): string | null {
  if (!cipher) return null;
  try {
    return maskApiKey(decryptSecret(cipher));
  } catch {
    return "已配置（无法解密，请重新填写）";
  }
}
