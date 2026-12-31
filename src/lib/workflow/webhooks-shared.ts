/** 入站 Webhook 的前后端共用部分：请求头名称、列表项与调用示例。签名规则见 server/webhooks.ts */

export const HOOK_HEADERS = { timestamp: "X-OA-Timestamp", signature: "X-OA-Signature", delivery: "X-OA-Delivery" } as const;
export const HOOK_NAME_MAX = 100;

export type WorkflowWebhookItem = {
  id: string;
  name: string;
  enabled: boolean;
  /** 相对本站的调用地址 */
  path: string;
  /** 「已配置」与末 4 位 */
  secret: string;
  /** 最近一次收到签名正确的投递 */
  lastTriggeredAt: Date | null;
  /** 最近一条触发历史的结果与原因；没触发过或历史已清理时为 null */
  lastStatus: string | null;
  lastError: string | null;
  createdAt: Date;
};

export type HookField = { key: string; type: string; required: boolean };

/** type 是 core/expression/value-type.ts 的 typeName */
const sampleOf = (type: string) => (type === "数字" ? 1 : type === "是/否" ? true : type.endsWith("列表") ? [] : type === "对象" ? {} : "text");
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** 可以直接在 bash 里运行的调用示例，密钥用占位文字。请求体只含开始节点的必填字段 */
export function hookExample(url: string, fields: HookField[]): string {
  const body = JSON.stringify(Object.fromEntries(fields.filter((f) => f.required).map((f) => [f.key, sampleOf(f.type)])));
  return [
    `URL=${quote(url)}`,
    `SECRET='<签名密钥>'`,
    `BODY=${quote(body)}`,
    `TS=$(date +%s)`,
    `ID="$TS-$RANDOM"`,
    `SIG=$(printf '%s' "$TS.$ID.$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')`,
    `curl "$URL" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "${HOOK_HEADERS.timestamp}: $TS" \\`,
    `  -H "${HOOK_HEADERS.delivery}: $ID" \\`,
    `  -H "${HOOK_HEADERS.signature}: sha256=$SIG" \\`,
    `  --data-binary "$BODY"`,
  ].join("\n");
}
