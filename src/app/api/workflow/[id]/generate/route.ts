import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { AiServiceError } from "@/lib/ai/client";
import { isSameOriginRequest } from "@/lib/ai/stream-response";
import { getCurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { GENERATE_PROMPT_MAX } from "@/lib/workflow/generate-shared";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { WorkflowDefinitionError } from "@/lib/workflow/server/definitions";
import { NodeError } from "@/lib/workflow/server/engine";
import { editWorkflowDraft, generateWorkflowDraft } from "@/lib/workflow/server/generate";

const err = (error: string, status: number) => NextResponse.json({ error }, { status });

const schema = z.object({ agentId: z.string().min(1, "请选择助手").max(200), prompt: z.string().trim().min(1, "请描述要做的流程").max(GENERATE_PROMPT_MAX, `描述不能超过 ${GENERATE_PROMPT_MAX} 个字`), definition: z.unknown().optional() });

/**
 * 画布「AI 生成」：返回校验过的流程定义；带上 definition（画布现有内容）时返回修改它的补丁。模型出错时返回明细。什么都不保存。
 * 不用 Server Action：同一页面的 Action 排队执行，生成期间会卡住保存；关掉弹窗也要能中断模型请求。
 */
export async function POST(req: NextRequest, { params }: RouteContext<"/api/workflow/[id]/generate">) {
  if (!isSameOriginRequest(req)) return err("请求来源无效", 403);
  const user = await getCurrentUser();
  if (!user) return err("登录已过期，请重新登录", 401);
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "请求参数错误", 400);
  const { id } = await params;
  const { definition, ...input } = parsed.data;
  try {
    return NextResponse.json(await (definition === undefined ? generateWorkflowDraft(db, user.id, id, input, req.signal) : editWorkflowDraft(db, user.id, id, { ...input, definition }, req.signal)));
  } catch (e) {
    if (e instanceof WorkflowAccessError) return err(e.message, e.status);
    if (e instanceof WorkflowDefinitionError) return err(e.message, 400);
    if (e instanceof NodeError || e instanceof AiServiceError) return err(e.message, 502);
    if (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError")) return err("模型长时间没有返回结果，请稍后重试", 504);
    console.error("[workflow] 生成流程草稿失败", e instanceof Error ? e.message : e);
    return err("生成失败，请稍后重试", 500);
  }
}
