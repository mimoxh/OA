import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { loadToolContext } from "@/lib/ai/tools";
import { collectDailyReport, dailyReportMessages } from "@/lib/ai/daily-report";
import { AssistError, resolveAssistAgent, runAssist } from "@/lib/ai/assist";
import { isSameOriginRequest, ndjsonResponse } from "@/lib/ai/stream-response";

const err = (error: string, status: number, extra?: object) => NextResponse.json({ error, ...extra }, { status });

const schema = z.object({ agentId: z.string().max(64).nullish() });

/**
 * 工作台智能日报的「AI 总结 / 今日建议」：以当前用户本人的权限与数据范围取数，NDJSON 流式返回。
 * 日报的数字与明细由工作台服务端直接渲染，不经过这里。
 */
export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) return err("请求来源无效", 403);
  const user = await getCurrentUser();
  if (!user) return err("登录已过期，请重新登录", 401);
  let body: z.output<typeof schema>;
  try {
    body = schema.parse(await req.json().catch(() => ({})));
  } catch {
    return err("请求参数错误", 400);
  }
  const ctx = await loadToolContext(db, user.id);
  if (!ctx) return err("当前账号不可用", 403);
  let agent: Awaited<ReturnType<typeof resolveAssistAgent>>;
  try {
    agent = await resolveAssistAgent(db, user.id, body.agentId);
  } catch (e) {
    if (e instanceof AssistError) return err(e.message, e.status, { code: e.code });
    throw e;
  }
  const messages = dailyReportMessages(await collectDailyReport(ctx));
  return ndjsonResponse(req.signal, (emit, signal) => runAssist(agent, messages, { signal, onDelta: emit }));
}
