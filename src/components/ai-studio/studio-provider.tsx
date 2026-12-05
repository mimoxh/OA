"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { subscribeRealtime } from "@/components/realtime/provider";
import { MOBILE_LAYOUT_QUERY } from "@/components/mobile/use-mobile-layout";

/** 其他模块（Cmd+K、无 React 上下文的代码）打开 AI Studio：window 事件 */
export const AI_STUDIO_EVENT = "oa:ai-studio";
/** AI 写操作生效 / 撤销后派发的全局变更通知（页面里有客户端缓存的组件可以据此自行重新拉取） */
export const AI_CHANGED_EVENT = "oa:ai-changed";

/** agentId / conversationId：打开时切换到指定助手（与其指定话题），如从「AI 协作中心」唤起某个助手或跳回原话题 */
export type AiStudioCommand = { action: "open" | "close" | "toggle" | "run"; prompt?: string; agentId?: string; conversationId?: string | null };

export function openAiStudio(cmd: AiStudioCommand = { action: "open" }) {
  window.dispatchEvent(new CustomEvent<AiStudioCommand>(AI_STUDIO_EVENT, { detail: cmd }));
}

type Ctx = {
  enabled: boolean;
  open: boolean;
  setOpen: (v: boolean) => void;
  toggle: () => void;
  /** 打开侧栏并立即发送一条指令（携带当前页面情境） */
  run: (prompt: string) => void;
  /** 待侧栏发送的指令（侧栏取走后清空） */
  pending: { id: number; text: string } | null;
  takePending: (id: number) => void;
  /** 打开侧栏并切换到指定助手（可指定话题） */
  openAgent: (agentId: string, conversationId?: string | null) => void;
  /** 待侧栏切换的助手 / 话题（侧栏取走后清空） */
  target: { id: number; agentId: string; conversationId: string | null } | null;
  takeTarget: (id: number) => void;
};

const StudioContext = createContext<Ctx | null>(null);

export function useAiStudio(): Ctx | null {
  return useContext(StudioContext);
}

const OPEN_KEY = "oa.aiStudio.open";
const isMobile = () => window.matchMedia(MOBILE_LAYOUT_QUERY).matches;

/**
 * 全局 AI Studio 状态：桌面端右侧常驻侧栏开合（记住上次状态）、Cmd/Ctrl + J 快捷键、Cmd+K 指令转交，
 * 以及 AI 执行 / 撤销后的画布联动刷新（实时事件 ai.changed → router.refresh()，按 300ms 合并）。
 */
export function AiStudioProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const router = useRouter();
  const [open, setOpenState] = useState(false);
  const [pending, setPending] = useState<{ id: number; text: string } | null>(null);
  const [target, setTarget] = useState<{ id: number; agentId: string; conversationId: string | null } | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    // 手机上是全屏抽屉，刷新后不自动弹出
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (enabled && !isMobile() && localStorage.getItem(OPEN_KEY) === "1") setOpenState(true);
  }, [enabled]);

  const setOpen = useCallback((v: boolean) => {
    setOpenState(v);
    if (!isMobile()) localStorage.setItem(OPEN_KEY, v ? "1" : "0");
  }, []);
  const toggle = useCallback(() => {
    setOpenState((v) => {
      if (!isMobile()) localStorage.setItem(OPEN_KEY, v ? "0" : "1");
      return !v;
    });
  }, []);
  const run = useCallback(
    (prompt: string) => {
      const text = prompt.trim();
      if (!text) return;
      setOpen(true);
      setPending({ id: ++seq.current, text });
    },
    [setOpen],
  );
  const takePending = useCallback((id: number) => setPending((p) => (p?.id === id ? null : p)), []);
  const openAgent = useCallback(
    (agentId: string, conversationId: string | null = null) => {
      setOpen(true);
      setTarget({ id: ++seq.current, agentId, conversationId });
    },
    [setOpen],
  );
  const takeTarget = useCallback((id: number) => setTarget((t) => (t?.id === id ? null : t)), []);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        toggle();
      }
    };
    const onCmd = (e: Event) => {
      const cmd = (e as CustomEvent<AiStudioCommand>).detail ?? { action: "open" };
      if (cmd.action === "run" && cmd.prompt) run(cmd.prompt);
      else if (cmd.action === "toggle") toggle();
      else if (cmd.action === "open" && cmd.agentId) openAgent(cmd.agentId, cmd.conversationId ?? null);
      else setOpen(cmd.action !== "close");
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(AI_STUDIO_EVENT, onCmd);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(AI_STUDIO_EVENT, onCmd);
    };
  }, [enabled, toggle, run, setOpen, openAgent]);

  // 画布联动：AI 在侧栏 / 聊天 / Hermes 中执行或撤销后，左侧当前页面重新拉取服务端数据（云文档正文另经 Yjs 实时同步）
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribeRealtime((e) => {
      if (e.type !== "ai.changed") return;
      window.dispatchEvent(new CustomEvent(AI_CHANGED_EVENT, { detail: e }));
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        router.refresh();
      }, 300);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [router]);

  const value = useMemo<Ctx>(
    () => ({ enabled, open: enabled && open, setOpen, toggle, run, pending, takePending, openAgent, target, takeTarget }),
    [enabled, open, setOpen, toggle, run, pending, takePending, openAgent, target, takeTarget],
  );
  return <StudioContext.Provider value={value}>{children}</StudioContext.Provider>;
}
