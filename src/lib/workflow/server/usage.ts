/**
 * 工作流调用模型的唯一入口：发出请求，并把每次调用记成一行 WorkflowAiUsage（不依赖 next/*）。
 *
 * 成功、失败、超时与取消都记；只记归属、模型、状态、用量与耗时，不记提示词、回答和错误明细。
 * 用量只取服务返回的数字，没有就为空，不估算。
 */
import "server-only";
import { AiServiceError, diagnoseAiError, streamChatCompletion, type AiEndpointConfig, type AiUsage, type ChatRequest } from "@/lib/ai/client";
import { MAX_ACTIVE_MS } from "../core/limits";
import { NodeError, type RootClient } from "./engine";

export type AiCallPurpose = "node" | "repair" | "generate";
export type AiCallStatus = "SUCCEEDED" | "TRUNCATED" | "REFUSED" | "HTTP_ERROR" | "TIMEOUT" | "DISCONNECTED" | "CANCELLED" | "FAILED";
export type AiCallOwner = { workflowId: string | null; runId?: string; nodeRunId?: string; userId: string; providerId: string };

export type AiCall = {
  endpoint: AiEndpointConfig;
  request: Pick<ChatRequest, "model" | "messages" | "temperature" | "maxTokens">;
  purpose: AiCallPurpose;
  owner: AiCallOwner;
  /** 到时中断。与 cancel 分开传，才能分清是超时还是有人取消 */
  timeout: AbortSignal;
  cancel?: AbortSignal;
};

const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const DISCONNECT_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);
const DISCONNECTED = { cause: { code: "UND_ERR_SOCKET" } };

class CallFailure extends Error {
  constructor(
    readonly status: AiCallStatus,
    /** 交给调用方的错误 */
    readonly error: unknown,
  ) {
    super(status);
  }
}

function classify(e: unknown, { endpoint, timeout, cancel }: AiCall): CallFailure {
  if (e instanceof CallFailure) return e;
  // 读取 JSON 回复时被中断会表现为「无法识别的内容」，所以先看信号，再看错误本身
  if (cancel?.aborted) return new CallFailure("CANCELLED", cancel.reason);
  if (timeout.aborted) return new CallFailure("TIMEOUT", timeout.reason);
  if (e instanceof AiServiceError) {
    if (e.status !== null) return new CallFailure("HTTP_ERROR", e);
    if (e.code === "content_filter") return new CallFailure("REFUSED", e);
    return new CallFailure(TIMEOUT_CODES.has(e.code ?? "") ? "TIMEOUT" : DISCONNECT_CODES.has(e.code ?? "") ? "DISCONNECTED" : "FAILED", e);
  }
  // 读到一半出错时 fetch 只说 terminated，换成看得懂的提示
  const code = (e as { cause?: { code?: string } } | null)?.cause?.code ?? "";
  if (TIMEOUT_CODES.has(code)) return new CallFailure("TIMEOUT", new AiServiceError(diagnoseAiError(endpoint.kind, { code: "ETIMEDOUT" })));
  if (DISCONNECT_CODES.has(code)) return new CallFailure("DISCONNECTED", new AiServiceError(diagnoseAiError(endpoint.kind, e)));
  return new CallFailure("FAILED", e);
}

/** 一次完整的回复；被拒绝、截断、中断或为空都算失败。超时与取消时抛出信号的 reason */
export async function callModel(client: RootClient, call: AiCall): Promise<{ content: string; usage: AiUsage | undefined }> {
  const { endpoint, request, purpose, owner, timeout, cancel } = call;
  const started = Date.now();
  let usage: AiUsage | undefined;
  const record = async (status: AiCallStatus) => {
    try {
      await client.workflowAiUsage.create({
        data: { ...owner, model: request.model, purpose, status, inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null, durationMs: Date.now() - started },
      });
    } catch (e) {
      // 记账失败不能让已经付过费的回复作废
      console.error("[workflow] 记录 AI 用量失败", e instanceof Error ? e.message : e);
    }
  };
  try {
    // 时限由 timeout 控制，客户端自带的 180 秒放宽到不会先触发
    const r = await streamChatCompletion(endpoint, { ...request, signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout, timeoutMs: MAX_ACTIVE_MS, onUsage: (u) => (usage = u) });
    usage = r.usage ?? usage;
    if (r.finishReason === "content_filter") throw new CallFailure("REFUSED", new NodeError("node_failed", "模型拒绝了这次请求，内容被模型服务拦截；请调整提示词，加大输出上限没有用"));
    if (r.finishReason === "length") throw new CallFailure("TRUNCATED", new NodeError("node_failed", "模型的回复达到输出上限，被截断；请调大输出上限，或让它少写一些"));
    // 这两种协议结束时一定带结束原因，没有就是连接提前关闭
    if (r.streamed && !r.finishReason && (endpoint.kind === "ANTHROPIC" || endpoint.kind === "GEMINI")) throw new CallFailure("DISCONNECTED", new AiServiceError(diagnoseAiError(endpoint.kind, DISCONNECTED)));
    const content = r.content.trim();
    if (!content) throw new CallFailure("FAILED", new NodeError("node_failed", "模型没有返回内容"));
    await record("SUCCEEDED");
    return { content, usage };
  } catch (e) {
    const failure = classify(e, call);
    await record(failure.status);
    throw failure.error;
  }
}
