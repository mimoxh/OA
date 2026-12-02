"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AiStreamEvent } from "@/lib/ai/stream-response";

export type AiStreamStatus = "idle" | "streaming" | "done" | "stopped" | "error";

export type AiStreamState = {
  status: AiStreamStatus;
  text: string;
  error: string | null;
  /** no_permission / no_agent 等：用于给出对应的引导 */
  code: string | null;
  /** 无法使用 AI 时服务端给出的替代内容（如基础版日报） */
  fallback: string | null;
};

const INITIAL: AiStreamState = { status: "idle", text: "", error: null, code: null, fallback: null };

/** 调用 NDJSON 流式 AI 接口；stop() 中断请求（服务端随之取消上游模型调用），已生成的内容保留 */
export function useAiStream() {
  const [state, setState] = useState<AiStreamState>(INITIAL);
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => () => ctrl.current?.abort(), []);

  const start = useCallback(async (url: string, body: unknown) => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    const live = () => ctrl.current === c;
    let text = "";
    setState({ ...INITIAL, status: "streaming" });
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: c.signal });
      if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").includes("ndjson")) {
        const j = (await res.json().catch(() => ({}))) as { error?: string; code?: string | null; fallback?: string; markdown?: string };
        if (!live()) return;
        if (res.ok && typeof j.markdown === "string") setState({ ...INITIAL, status: "done", text: j.markdown });
        else setState({ ...INITIAL, status: "error", error: j.error ?? `请求失败（${res.status}）`, code: j.code ?? null, fallback: j.fallback ?? null });
        return;
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let e: AiStreamEvent;
          try {
            e = JSON.parse(line) as AiStreamEvent;
          } catch {
            continue;
          }
          if (!live()) return;
          if (e.t === "delta") {
            text += e.d;
            setState((s) => ({ ...s, text }));
          } else if (e.t === "error") {
            setState({ ...INITIAL, status: "error", text, error: e.error });
            return;
          } else {
            setState({ ...INITIAL, status: "done", text });
            return;
          }
        }
      }
      if (live()) setState({ ...INITIAL, status: text ? "done" : "error", text, error: text ? null : "连接已中断，请重试" });
    } catch {
      if (!live()) return;
      if (c.signal.aborted) setState((s) => ({ ...s, status: "stopped" }));
      else setState({ ...INITIAL, status: "error", text, error: "网络错误，请稍后重试" });
    }
  }, []);

  const stop = useCallback(() => ctrl.current?.abort(), []);
  const reset = useCallback(() => {
    const c = ctrl.current;
    ctrl.current = null;
    c?.abort();
    setState(INITIAL);
  }, []);

  return { ...state, start, stop, reset };
}
