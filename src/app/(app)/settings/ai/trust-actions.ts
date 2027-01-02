"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { resetTrustPolicies, setTrustPolicy } from "@/lib/ai/actions/trust";
import { TRUST_MAX_PER_MINUTE, TRUST_MIN_PER_MINUTE } from "@/lib/ai/actions/trust-shared";

/** 本人的 AI 免确认设置：只作用于登录本人，userId 来自会话 */
const trustSchema = z.object({
  actionName: z.string().min(1).max(80),
  autoApprove: z.boolean(),
  maxPerMinute: z.number().int().min(TRUST_MIN_PER_MINUTE, `每分钟至少 ${TRUST_MIN_PER_MINUTE} 次`).max(TRUST_MAX_PER_MINUTE, `每分钟最多 ${TRUST_MAX_PER_MINUTE} 次`).nullable().optional(),
});

/** 开启 / 关闭某个动作的免确认，或调整每分钟上限；没有开关的动作由服务端拒绝 */
export async function setTrustPolicyAction(input: z.input<typeof trustSchema>) {
  return runAction("ai:use", async (user) => {
    const r = await setTrustPolicy(db, user.id, parseInput(trustSchema, input));
    revalidatePath("/settings/ai");
    return r;
  });
}

/** 关闭本人全部免确认 */
export async function resetTrustPoliciesAction() {
  return runAction("ai:use", async (user) => {
    const count = await resetTrustPolicies(db, user.id);
    revalidatePath("/settings/ai");
    return { count };
  });
}
