import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { getDocAccess } from "@/lib/docs/access";
import { AssistError, resolveAssistAgent, runAssist } from "@/lib/ai/assist";
import { isSameOriginRequest, ndjsonResponse } from "@/lib/ai/stream-response";
import { buildInlineAiMessages, INLINE_AI_ACTION_KEYS, INLINE_AI_MAX_INPUT } from "@/lib/ai/shared";

const err = (error: string, status: number, extra?: object) => NextResponse.json({ error, ...extra }, { status });

const schema = z.object({
  docId: z.string().min(1).max(64),
  action: z.enum(INLINE_AI_ACTION_KEYS),
  text: z.string().trim().min(1, "请先选中文字").max(INLINE_AI_MAX_INPUT, `选中的文字过长，最多 ${INLINE_AI_MAX_INPUT} 字`),
  agentId: z.string().max(64).nullish(),
});

/** 编辑器内联 AI：对选中文字做总结 / 润色 / 续写 / 翻译，NDJSON 流式返回；只能处理自己有权阅读的文档 */
export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) return err("请求来源无效", 403);
  const user = await getCurrentUser();
  if (!user) return err("登录已过期，请重新登录", 401);
  let body: z.output<typeof schema>;
  try {
    body = schema.parse(await req.json());
  } catch (e) {
    return err(e instanceof z.ZodError ? (e.issues[0]?.message ?? "请求参数错误") : "请求参数错误", 400);
  }
  const access = await getDocAccess(user, body.docId);
  if (!access?.canRead) return err("文档不存在或没有访问权限", 404);
  let agent: Awaited<ReturnType<typeof resolveAssistAgent>>;
  try {
    agent = await resolveAssistAgent(db, user.id, body.agentId);
  } catch (e) {
    if (e instanceof AssistError) return err(e.message, e.status, { code: e.code });
    throw e;
  }
  const messages = buildInlineAiMessages(body.action, body.text, access.doc.title);
  return ndjsonResponse(req.signal, (emit, signal) => runAssist(agent, messages, { signal, onDelta: emit }));
}
