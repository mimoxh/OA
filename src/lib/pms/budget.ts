/** 项目预算的共享解析：Server Action、项目对话框与内联编辑必须使用同一套规则。 */
export type BudgetParseResult = { ok: true; value: number } | { ok: false; error: string };

const MAX_BUDGET = 999999999999.99;
const PLAIN_NUMBER = /^-?\d+(?:\.\d+)?$/;
const DECIMAL_ERROR = "预算最多保留两位小数";

function decimalsIn(text: string): number {
  return text.split(".")[1]?.length ?? 0;
}

export function parseBudget(input: unknown): BudgetParseResult {
  if (input === null || input === undefined) return { ok: true, value: 0 };
  let text: string;
  let value: number;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return { ok: false, error: "预算必须是数字" };
    value = input;
    text = String(input);
    if (value < 0) return { ok: false, error: "预算不能为负数" };
    // JS 只有很大 / 很小的 number 会以指数形式 stringify。此时不能再按小数位文本判断：
    // 小于 1 的必定比两位小数更精细，大的则一定超出预算上限。
    if (/e/i.test(text)) return { ok: false, error: value < 1 ? DECIMAL_ERROR : "预算超出范围" };
  } else if (typeof input === "string") {
    text = input.trim();
    if (!text) return { ok: true, value: 0 };
    text = text.replace(/^[¥￥]/, "").replace(/[\s,，]/g, "");
    if (!PLAIN_NUMBER.test(text)) return { ok: false, error: "预算必须是数字" };
    value = Number(text);
  } else {
    return { ok: false, error: "预算必须是数字" };
  }
  if (!PLAIN_NUMBER.test(text)) return { ok: false, error: "预算必须是数字" };
  if (value < 0) return { ok: false, error: "预算不能为负数" };
  if (decimalsIn(text) > 2) return { ok: false, error: DECIMAL_ERROR };
  if (value > MAX_BUDGET) return { ok: false, error: "预算超出范围" };
  return { ok: true, value };
}
