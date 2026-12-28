"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  cloneViewPrefs,
  emptyViewPrefs,
  hidePreset as hidePresetPref,
  moveView,
  orderViews,
  resolveViews,
  setDefaultView as setDefaultViewPref,
  showPreset as showPresetPref,
  type ViewPrefs,
} from "@/lib/base/core/view-prefs";
import { createViewPrefsQueue } from "./lib/prefs-queue";
import type { WorkspaceClient, WorkspaceView } from "./lib/table-client";

const samePrefs = (a: ViewPrefs, b: ViewPrefs) => JSON.stringify(a) === JSON.stringify(b);
const trustedPrefs = (raw: ViewPrefs | undefined): ViewPrefs => (raw ? cloneViewPrefs(raw) : emptyViewPrefs());

export interface ViewPrefsController {
  supported: boolean;
  prefs: ViewPrefs;
  orderedViews: WorkspaceView[];
  visibleViews: WorkspaceView[];
  hiddenViews: WorkspaceView[];
  defaultViewId: string | null;
  fellBack: boolean;
  customized: boolean;
  adoptPayloadPrefs: (incoming: ViewPrefs | undefined, incomingViews?: readonly WorkspaceView[]) => void;
  move: (viewId: string, targetId: string, place: "before" | "after") => void;
  moveBy: (viewId: string, delta: -1 | 1) => void;
  hide: (viewId: string, name: string) => void;
  show: (viewId: string) => void;
  setDefault: (viewId: string) => void;
  reset: () => void;
}

/** 视图页签偏好状态：乐观更新；latest-wins 队列落库，失败回到最后一个服务端确认状态。 */
export function useViewPrefs({
  client,
  views,
  initialPrefs,
  initialViewId,
}: {
  client: WorkspaceClient;
  views: readonly WorkspaceView[];
  initialPrefs?: ViewPrefs;
  initialViewId?: string | null;
}): ViewPrefsController {
  const supported = typeof client.saveViewPrefs === "function" && typeof client.resetViewPrefs === "function";
  const [prefs, setPrefsState] = useState<ViewPrefs>(() => trustedPrefs(initialPrefs));
  const setLocal = (next: ViewPrefs) => {
    setPrefsState(cloneViewPrefs(next));
  };

  const [queue] = useState(() => {
    const q = createViewPrefsQueue({
      // client 在 BaseWorkspace 里按表 memo；队列与组件同生命周期，直接捕获初始客户端
      writer: (target) => (target.reset ? client.resetViewPrefs!() : client.saveViewPrefs!(target.prefs)),
      onConfirmed: (saved, { final }) => {
        // 还有更新的本地操作在 pending 时，旧响应不能覆盖它
        if (final) setLocal(saved);
      },
      onFailure: (error, confirmed) => {
        setLocal(confirmed);
        toast.error(error instanceof Error ? error.message : "保存视图偏好失败");
      },
    });
    if (initialPrefs) q.adoptConfirmed(initialPrefs);
    return q;
  });

  const [seenPayloadPrefs, setSeenPayloadPrefs] = useState<ViewPrefs | undefined>(initialPrefs);
  const initialResolved = useMemo(() => resolveViews(views, trustedPrefs(initialPrefs)), [initialPrefs, views]);
  const [sessionViewId, setSessionViewId] = useState<string | null>(() =>
    initialViewId && initialResolved.hidden.some((view) => view.id === initialViewId) ? initialViewId : null,
  );
  // 首屏通常还没有异步 payload；第一批视图到达时只补判一次 initialViewId 是否是被隐藏的预置视图
  const sessionCheckedRef = useRef(views.length > 0);

  const write = (target: ViewPrefs, opts: { reset?: boolean } = {}) => {
    if (!supported) return;
    queue.enqueue({ prefs: target, reset: opts.reset });
  };

  const adoptPayloadPrefs = (incoming: ViewPrefs | undefined, incomingViews?: readonly WorkspaceView[]) => {
    if (!supported || incoming === seenPayloadPrefs) return;
    // 即使这次因本地保存在路上而不能采用，也把它标记为已见：当前载荷比用户的本地改动旧，
    // 保存结束后不能反过来用旧载荷覆盖；真正的下一次 reload 会带来新引用。
    setSeenPayloadPrefs(incoming);
    if (queue.busy()) return;
    // 服务端 / table-client 已经按完整视图集规范化。这里必须信任它：项目页会过滤 preset_standalone，
    // 再规范化会丢掉它在 order 里的位置。
    const next = trustedPrefs(incoming);
    const baseViews = incomingViews ?? views;
    if (!sessionCheckedRef.current) {
      sessionCheckedRef.current = true;
      if (initialViewId && resolveViews(baseViews, next).hidden.some((view) => view.id === initialViewId)) setSessionViewId(initialViewId);
    }
    if (queue.adoptConfirmed(next)) setLocal(next);
  };

  const apply = (next: ViewPrefs) => {
    setLocal(next);
    write(next);
  };

  const value = useMemo(() => {
    const orderedViews = supported ? orderViews(views, prefs.order) : [...views];
    const resolved = supported ? resolveViews(views, prefs) : { visible: [...views], hidden: [], defaultViewId: views[0]?.id ?? null, fellBack: false };
    const visibleIds = new Set(resolved.visible.map((view) => view.id));
    const visibleViews = orderedViews.filter((view) => visibleIds.has(view.id) || view.id === sessionViewId);
    const hiddenViews = orderedViews.filter((view) => resolved.hidden.some((hidden) => hidden.id === view.id) && view.id !== sessionViewId);
    const customized = prefs.order.length > 0 || prefs.hiddenPresetIds.length > 0 || prefs.defaultViewId !== null;
    return { orderedViews, visibleViews, hiddenViews, defaultViewId: resolved.defaultViewId, fellBack: resolved.fellBack, customized };
  }, [supported, views, prefs, sessionViewId]);

  const fallbackSeenRef = useRef(initialResolved.fellBack);
  useEffect(() => {
    if (value.fellBack && !fallbackSeenRef.current) toast("至少保留 1 个视图，已显示「全部任务」");
    fallbackSeenRef.current = value.fellBack;
  }, [value.fellBack]);

  return {
    supported,
    prefs,
    ...value,
    adoptPayloadPrefs,
    move: (viewId, targetId, place) => {
      if (!supported) return;
      apply(moveView(views, prefs, viewId, targetId, place));
    },
    moveBy: (viewId, delta) => {
      if (!supported) return;
      const ids = value.visibleViews.map((view) => view.id);
      const index = ids.indexOf(viewId);
      const targetIndex = index + delta;
      if (index < 0 || targetIndex < 0 || targetIndex >= ids.length) return;
      apply(moveView(views, prefs, viewId, ids[targetIndex], delta < 0 ? "before" : "after"));
    },
    hide: (viewId, name) => {
      if (!supported) return;
      if (sessionViewId === viewId) setSessionViewId(null);
      const result = hidePresetPref(views, prefs, viewId);
      const unchanged = samePrefs(result.prefs, prefs);
      if (unchanged && !result.fellBack) return;
      if (!unchanged) apply(result.prefs);
      // hidePreset 已经把「全部任务」从 hidden 里救回来时，resolveViews 看到的是合法状态、不再带 fellBack；
      // 所以主动隐藏造成的兜底必须在这里提示。视图被删除导致的被动兜底仍由上面的状态监听覆盖。
      if (result.fellBack) toast("至少保留 1 个视图，已显示「全部任务」");
      else toast.success(`已隐藏「${name}」，可在「管理视图」里恢复`);
    },
    show: (viewId) => {
      if (!supported) return;
      apply(showPresetPref(prefs, viewId));
    },
    setDefault: (viewId) => {
      if (!supported) return;
      apply(setDefaultViewPref(prefs, viewId));
    },
    reset: () => {
      if (!supported) return;
      setSessionViewId(null);
      const empty = emptyViewPrefs();
      setLocal(empty);
      write(empty, { reset: true });
      toast.success("已恢复默认预置视图");
    },
  };
}
