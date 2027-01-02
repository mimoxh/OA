import "./setup-db";
import { db } from "@/lib/db";
import { oaActions } from "@/lib/ai/actions/domains/oa";
import { ALL_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";

export const viewer = (id: string, permissions: string[], dataScopes: DataScopeMap = ALL_DATA_SCOPES) => ({ id, name: id, departmentId: null, permissions, dataScopes });
export type TestViewer = ReturnType<typeof viewer>;

export const aiContext = (user: TestViewer) => ({ client: db, user, disabledApps: new Set<never>() });

/** 以某成员的身份直接执行 OA 域的只读 AI 动作 */
export async function runReadAction(user: TestViewer, name: string, input: object): Promise<unknown> {
  const def = oaActions.find((a) => a.name === name);
  if (def?.access !== "read") throw new Error(`没有只读动作 ${name}`);
  return (def.run as (ctx: unknown, input: unknown) => Promise<unknown>)(aiContext(user), input);
}
