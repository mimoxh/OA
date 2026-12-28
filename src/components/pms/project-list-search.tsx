"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { SearchBox } from "@/components/ui/search-box";

/**
 * /pms 项目列表的搜索框：q 同步进 URL（防抖 300ms；Enter 与清空立即生效）。
 * - 拼下一个 URL 时读取触发当下 location.search 里的参数，防抖途中点筛选丸不会被回滚；
 * - 外部改掉 q（侧栏「全部项目」、前进后退）会收编进输入框；自己写入的回声不会覆盖正在输入的文字。
 */
export function ProjectListSearch({ className }: { className?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const urlQ = params.get("q") ?? "";
  const [value, setValue] = useState(urlQ);
  const [seen, setSeen] = useState(urlQ);
  // 自己写入 URL 的最后值（state 而不是 ref：渲染期收编要读它）；回声不覆盖正在输入的文字
  const [written, setWritten] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // 渲染期收编：urlQ 变了且不是自己写入的回声 → 采用外部值；回声则保留用户正在输入的文字
  if (urlQ !== seen) {
    setSeen(urlQ);
    // 回声一到就结清：不结清的话回退历史撞上同一个 q 会被误当回声，框空着列表却在过滤
    setWritten(null);
    if (urlQ !== written) setValue(urlQ);
  }

  useEffect(() => () => clearTimeout(timer.current), []);

  const apply = (v: string) => {
    const next = new URLSearchParams(window.location.search);
    if (v) next.set("q", v);
    else next.delete("q");
    next.delete("page");
    setWritten(v);
    const query = next.toString();
    router.replace(`${pathname}${query ? `?${query}` : ""}`, { scroll: false });
  };

  const change = (v: string) => {
    setValue(v);
    clearTimeout(timer.current);
    // 清空（清空按钮或删光）立即生效，其余输入防抖
    timer.current = v === "" ? undefined : setTimeout(() => apply(v), 300);
    if (v === "") apply(v);
  };

  const submit = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    apply(value);
  };

  return <SearchBox value={value} onChange={change} onSubmit={submit} placeholder="搜索项目名称或编码" className={className} />;
}
