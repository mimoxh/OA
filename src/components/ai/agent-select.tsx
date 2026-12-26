"use client";

import { useEffect, useState } from "react";
import { listAssistAgentsAction } from "@/app/(app)/messages/ai-actions";
import type { AssistAgent } from "@/lib/ai/assist";
import { cn } from "@/lib/utils";

const STORAGE_KEY = "oa.ai.assistAgent";

export function savedAssistAgent(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** 记住上次选择的 AI 助手（浏览器本地，只存 Agent id） */
export function useAssistAgents() {
  const [agents, setAgents] = useState<AssistAgent[] | null>(null);
  const [agentId, setAgentIdState] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const saved = savedAssistAgent();
    listAssistAgentsAction().then((r) => {
      if (!alive || !r.ok) return;
      setAgents(r.data.agents);
      setAgentIdState((cur) => {
        const preferred = cur ?? saved;
        return preferred && r.data.agents.some((a) => a.id === preferred) ? preferred : (r.data.agents[0]?.id ?? null);
      });
    });
    return () => {
      alive = false;
    };
  }, []);
  const setAgentId = (id: string) => {
    setAgentIdState(id);
    try {
      localStorage.setItem(STORAGE_KEY, id);
    } catch {}
  };
  return { agents, agentId, setAgentId };
}

export function AgentSelect({ agents, value, onChange, disabled, className }: { agents: AssistAgent[] | null; value: string | null; onChange: (id: string) => void; disabled?: boolean; className?: string }) {
  if (!agents || agents.length < 2) return null;
  return (
    <select
      aria-label="选择 AI 助手"
      value={value ?? ""}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className={cn("h-7 min-w-0 max-w-[160px] truncate rounded-md border border-line bg-canvas px-1.5 text-xs text-ink-2 outline-none focus:border-accent disabled:opacity-50", className)}
    >
      {agents.map((a) => (
        <option key={a.id} value={a.id}>
          {a.name}
        </option>
      ))}
    </select>
  );
}
