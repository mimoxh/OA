"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { subscribeRealtime } from "@/components/realtime/provider";
import { INBOX_CHANGED_EVENT } from "@/components/shell/use-inbox-count";

/** 有新待办，或在别处处理、撤销了：重新读取当前页 */
export function useInboxRefresh() {
  const router = useRouter();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => router.refresh(), 300);
    };
    const off = subscribeRealtime((e) => {
      if (e.type === "ai.pending" || e.type === "ai.changed" || e.type === "reconnected") soon();
    });
    window.addEventListener(INBOX_CHANGED_EVENT, soon);
    return () => {
      off();
      window.removeEventListener(INBOX_CHANGED_EVENT, soon);
      if (timer) clearTimeout(timer);
    };
  }, [router]);
}
