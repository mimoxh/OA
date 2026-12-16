/**
 * AI 流式接口的响应格式（NDJSON，每行一个事件）：
 *   {"t":"delta","d":"文本增量"} … {"t":"done"} | {"t":"error","error":"可读的中文原因"}
 * 客户端断开（停止生成）时通过 signal 中断上游模型请求。
 */
import { AiServiceError } from "./client";
import { AssistError } from "./assist";
import { parseUrlBounded } from "@/lib/url/bounded";

export type AiStreamEvent = { t: "delta"; d: string } | { t: "done"; finishReason?: string | null } | { t: "error"; error: string };

export function aiErrorMessage(e: unknown): string {
  if (e instanceof AssistError || e instanceof AiServiceError) return e.message;
  return "AI 生成失败，请稍后重试";
}

export function ndjsonResponse(
  signal: AbortSignal,
  run: (emit: (delta: string) => void, signal: AbortSignal) => Promise<{ finishReason?: string | null } | void>,
): Response {
  const encoder = new TextEncoder();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(out) {
      const send = (e: AiStreamEvent) => {
        if (controller.signal.aborted) return;
        try {
          out.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
        } catch {
          controller.abort();
        }
      };
      try {
        const r = await run((d) => d && send({ t: "delta", d }), controller.signal);
        send({ t: "done", finishReason: r?.finishReason ?? null });
      } catch (e) {
        if (!controller.signal.aborted) {
          if (!(e instanceof AssistError || e instanceof AiServiceError)) console.error("[ai] 流式生成失败", e instanceof Error ? e.message : e);
          send({ t: "error", error: aiErrorMessage(e) });
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        try {
          out.close();
        } catch {}
      }
    },
    cancel() {
      controller.abort();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}

/** 仅接受同源的浏览器请求（流式接口不是 Server Action，没有内置的来源校验） */
export function isSameOriginRequest(req: { headers: Headers; nextUrl: { origin: string } }): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const source = parseUrlBounded(origin);
  if (!source) return false;
  if (source.origin === req.nextUrl.origin) return true;
  // Next.js 可能把回环地址规范化为 localhost（例如通过 127.0.0.1 访问时），此时按 Host 头比对
  const own = parseUrlBounded(req.nextUrl.origin);
  return !!own && source.protocol === own.protocol && source.host === req.headers.get("host")?.toLowerCase();
}
