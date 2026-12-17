/** Server Action 结果断言（v5 与非 v5 测试共用，不依赖会话替身） */
import assert from "node:assert/strict";
import type { ActionResult } from "@/lib/action";

/** 动作必须成功：失败时报出错误文案与错误码，成功时返回 data */
export function mustSucceed<T>(res: ActionResult<T>, what: string): T {
  assert.ok(res.ok, `${what}应成功：${JSON.stringify(res)}`);
  return res.data;
}

/** 动作必须以指定错误码之一失败（OrcaPluginError.code 原样透传） */
export function mustFail(res: ActionResult<unknown>, codes: string | readonly string[], what: string): void {
  assert.equal(res.ok, false, `${what}应被拒绝`);
  assert.ok(!res.ok && res.code && [codes].flat().includes(res.code), `${what}：${JSON.stringify(res)}`);
}

/** 未登录（含已停用账号）调用动作的统一结果 */
export const SIGNED_OUT = { ok: false, error: "登录已过期，请重新登录" } as const;
