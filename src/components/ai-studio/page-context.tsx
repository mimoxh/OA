"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { inferPagePointer, type PageEntityType, type PagePointer } from "@/lib/ai/studio/shared";

/**
 * 页面情境注册（PageEntityContext）：业务页面渲染 <RegisterPageContext entityType="doc" entityId={id} />，
 * AI Studio 侧栏读取当前指针；没有注册的页面按路由兜底推断。只登记类型与 id，标题与内容由服务端按权限重新读取。
 */
type Entry = { key: number; entityType: PageEntityType; entityId: string | null };

let entries: Entry[] = [];
let seq = 0;
const subs = new Set<() => void>();
const emit = () => subs.forEach((l) => l());
const subscribe = (l: () => void) => {
  subs.add(l);
  return () => subs.delete(l);
};
const snapshot = () => entries;

export function RegisterPageContext({ entityType, entityId }: { entityType: PageEntityType; entityId?: string | null }) {
  useEffect(() => {
    const key = ++seq;
    // 后注册的（更内层 / 更晚打开的页面）优先
    entries = [...entries, { key, entityType, entityId: entityId ?? null }];
    emit();
    return () => {
      entries = entries.filter((e) => e.key !== key);
      emit();
    };
  }, [entityType, entityId]);
  return null;
}

/** 当前页面的情境指针：优先页面显式注册，否则按路由推断；无法识别的页面为 null */
export function useCurrentPagePointer(): PagePointer | null {
  const pathname = usePathname();
  const search = useSearchParams();
  const list = useSyncExternalStore(subscribe, snapshot, snapshot);
  const top = list.at(-1);
  if (top) return { route: pathname, entityType: top.entityType, entityId: top.entityId };
  return inferPagePointer(pathname, search.toString());
}
