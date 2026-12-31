/**
 * 已知模型的输出上限，以及是否接受自定义 temperature。新增模型只改这里。
 * 不认识的模型（自建、网关别名）不拦也不改，由服务自己判断。
 */

export type ModelLimits = {
  /** 单次输出的 token 上限，含思考部分；不确定时为 null */
  maxOutputTokens: number | null;
  /** 为 false 时请求体不带 temperature，带了会被服务以 400 拒绝 */
  temperature: boolean;
};

/** 取第一个匹配的 */
const RULES: readonly (readonly [RegExp, ModelLimits])[] = [
  [/^claude-(fable|mythos)-5(-[12])?$/, { maxOutputTokens: 128_000, temperature: false }],
  [/^claude-(opus|sonnet)-5(-[56])?$/, { maxOutputTokens: 128_000, temperature: false }],
  [/^claude-haiku-5-5$/, { maxOutputTokens: 128_000, temperature: false }],
  // 其他 5.x：上限未确认
  [/^claude-[a-z]+-5(-\d{1,2})?$/, { maxOutputTokens: null, temperature: false }],
  [/^claude-opus-4-[78]$/, { maxOutputTokens: 128_000, temperature: false }],
  [/^claude-(opus|sonnet)-4-6$/, { maxOutputTokens: 128_000, temperature: true }],
  [/^claude-(opus|sonnet|haiku)-4-5$/, { maxOutputTokens: 64_000, temperature: true }],
  [/^gpt-5(-mini|-nano)?$/, { maxOutputTokens: 128_000, temperature: true }],
  [/^gpt-4\.1(-mini|-nano)?$/, { maxOutputTokens: 32_768, temperature: true }],
  [/^gpt-4o(-mini)?$/, { maxOutputTokens: 16_384, temperature: true }],
  [/^gemini-2\.5-(pro|flash|flash-lite)$/, { maxOutputTokens: 65_536, temperature: true }],
];

const UNKNOWN: ModelLimits = { maxOutputTokens: null, temperature: true };

/** 去掉网关加的厂商前缀与快照日期；Claude 的版本号统一用连字符 */
function canonicalModel(model: string): string {
  const id = model
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/^(?:[a-z]+\.)?anthropic\./, "")
    .replace(/[-@](?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  return id.startsWith("claude-") ? id.replaceAll(".", "-") : id;
}

export function modelLimits(model: string): ModelLimits {
  const id = canonicalModel(model);
  return RULES.find(([pattern]) => pattern.test(id))?.[1] ?? UNKNOWN;
}

/** 超过已知上限时返回说明，否则为 null */
export function maxTokensProblem(model: string, maxTokens: number): string | null {
  const { maxOutputTokens } = modelLimits(model);
  return maxOutputTokens !== null && maxTokens > maxOutputTokens ? `输出上限 ${maxTokens} 超过模型「${model}」支持的 ${maxOutputTokens}` : null;
}

/** OpenAI 的推理模型不接受 max_tokens，要用 max_completion_tokens；兼容服务大多只认前者 */
export const openAiMaxTokensKey = (model: string) => (/^(o\d|gpt-[5-9])/.test(canonicalModel(model)) ? "max_completion_tokens" : "max_tokens");
