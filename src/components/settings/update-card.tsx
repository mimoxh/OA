"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Copy, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Card, Property } from "@/components/ui/page";
import { copyWithToast } from "@/lib/clipboard";
import { formatDateTime } from "@/lib/format";
import type { TagColor } from "@/lib/labels";
import { shortCommit, UPDATE_COMMAND, UPDATE_TIMEOUT_MS, type ImageVersion, type UpdateState, type UpdateStatus } from "@/lib/update/shared";

const API = "/api/settings/update";
const POLL_MS = 3000;
const SLOW_MS = 3 * 60_000;
/** 更新完成后整页重新加载（旧页面的脚本与新服务端不匹配），用它把结果带到新页面 */
const DONE_KEY = "oa.update.done";

const STATES: Record<UpdateState, { label: string; color: TagColor }> = {
  latest: { label: "已是最新", color: "green" },
  available: { label: "有新版本", color: "blue" },
  unconfigured: { label: "未配置远程源", color: "gray" },
  error: { label: "检查失败", color: "red" },
  updating: { label: "正在更新", color: "orange" },
  unknown: { label: "无法比较版本", color: "gray" },
};

type Progress = { phase: "pulling" | "restarting"; slow: boolean } | "timeout" | null;

const versionKey = (v: ImageVersion) => `${v.commit}|${v.builtAt}`;
const noSubscribe = () => () => {};

/** 按浏览器时区显示；容器里的服务端是 UTC，不能在服务端格式化 */
function LocalTime({ value }: { value: string | null }) {
  return <span className="font-mono">{useSyncExternalStore(noSubscribe, () => formatDateTime(value), () => "—")}</span>;
}

function Version({ value }: { value: ImageVersion | null }) {
  if (!value) return <span className="text-ink-3">—</span>;
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
      <span className="font-mono">{value.version ?? "未知版本"}</span>
      <span className="font-mono text-ink-2" title={value.commit ?? undefined}>
        {shortCommit(value.commit) ?? "未知提交"}
      </span>
      {value.builtAt && (
        <span className="text-[13px] text-ink-3">
          构建于 <LocalTime value={value.builtAt} />
        </span>
      )}
    </span>
  );
}

function CopyCommand() {
  return (
    <span className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-sunken py-0.5 pl-2 pr-0.5">
      <code className="font-mono text-[12.5px] text-ink">{UPDATE_COMMAND}</code>
      <IconButton aria-label="复制更新命令" title="复制" onClick={() => void copyWithToast(UPDATE_COMMAND, "已复制更新命令", { label: "更新命令" })}>
        <Copy className="size-3.5" />
      </IconButton>
    </span>
  );
}

function Notice({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="border-t border-line px-5 py-4 text-[13.5px] leading-relaxed text-ink-2 max-md:px-4">
      <div className="mb-1 flex items-center gap-2 font-medium text-ink">{title}</div>
      {children}
    </div>
  );
}

/** 请求更新接口；失败时抛出服务端给的中文原因，拿不到原因（连接断开、反向代理的错误页）时 message 为空 */
async function request(path: string, method: "GET" | "POST"): Promise<UpdateStatus> {
  const res = await fetch(`${API}${path}`, { method, cache: "no-store" }).catch(() => null);
  const body = (await res?.json().catch(() => null)) as (UpdateStatus & { error?: string | null }) | null;
  if (!res?.ok || !body) throw new Error(body?.error ?? "");
  return body;
}

export function UpdateCard({ initial }: { initial: UpdateStatus }) {
  const router = useRouter();
  const [status, setStatus] = useState(initial);
  const [checking, setChecking] = useState(false);
  const [progress, setProgress] = useState<Progress>(initial.state === "updating" ? { phase: "pulling", slow: false } : null);
  const updating = progress !== null && progress !== "timeout";
  const from = versionKey(status.current);

  useEffect(() => {
    const done = sessionStorage.getItem(DONE_KEY);
    if (!done) return;
    sessionStorage.removeItem(DONE_KEY);
    toast.success(
      <>
        更新完成，已运行 <span className="font-mono">{done}</span>
      </>,
      { duration: 10_000 },
    );
  }, []);

  useEffect(() => {
    if (!updating) return;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;

    const probe = async (): Promise<UpdateStatus | null> => {
      try {
        const health = await fetch("/health", { cache: "no-store", signal: AbortSignal.timeout(5000) });
        return health.status >= 500 ? null : await request("", "GET");
      } catch {
        return null;
      }
    };
    const poll = async () => {
      const next = await probe();
      if (stopped) return;
      if (next && versionKey(next.current) !== from) {
        sessionStorage.setItem(DONE_KEY, shortCommit(next.current.commit) ?? next.current.version ?? "新版本");
        window.location.reload();
        return;
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed > UPDATE_TIMEOUT_MS || (next && next.state !== "updating")) {
        if (next) setStatus(next);
        setProgress("timeout");
        return;
      }
      setProgress({ phase: next ? "pulling" : "restarting", slow: elapsed > SLOW_MS });
      timer = setTimeout(poll, POLL_MS);
    };
    timer = setTimeout(poll, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [updating, from]);

  const check = async () => {
    setChecking(true);
    try {
      const next = await request("/check", "POST");
      setStatus(next);
      setProgress(null);
      if (next.state === "latest") toast.success("已是最新版本");
      else if (next.state === "error") toast.error("检查失败，请查看原因");
      // 刷新侧栏与导航的提示点
      router.refresh();
    } catch (e) {
      toast.error((e as Error).message || "网络错误，请稍后重试");
    } finally {
      setChecking(false);
    }
  };

  const apply = async () => {
    try {
      setStatus(await request("/apply", "POST"));
    } catch (e) {
      const reason = (e as Error).message;
      if (reason) {
        toast.error(reason);
        return;
      }
      // 没有拿到响应：容器可能已经在重启，进入等待
    }
    setProgress({ phase: "pulling", slow: false });
  };

  const state = STATES[updating ? "updating" : status.state];
  const neverChecked = status.state === "unknown" && !status.checkedAt;
  return (
    <Card data-update-state={updating ? "updating" : status.state}>
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 max-md:px-4">
        <Badge color={state.color} className="text-[14px]">
          {neverChecked && !updating ? "尚未检查" : state.label}
        </Badge>
        <div className="flex flex-wrap items-center gap-2">
          <Button loading={checking} disabled={updating || status.state === "unconfigured"} onClick={() => void check()}>
            {!checking && <RefreshCw className="size-3.5" />}
            立即检查
          </Button>
          <ConfirmButton
            variant="primary"
            disabled={updating || checking || !status.updateAvailable || !status.updaterConfigured}
            title="更新并重启 OA？"
            description={
              <>
                将更新到 <span className="font-mono">{[status.latest?.version, shortCommit(status.latest?.commit ?? null)].filter(Boolean).join(" · ") || "最新镜像"}</span>
                。更新期间 OA 会短暂中断约 15–60 秒，所有人都会受影响；数据库、附件和上传的文件保存在数据卷里，不会丢失。
              </>
            }
            confirmText="更新并重启"
            onConfirm={apply}
          >
            一键更新并重启
          </ConfirmButton>
        </div>
      </div>

      <div className="border-t border-line px-5 py-2 text-[14px] max-md:px-4">
        <Property label="当前版本">
          <Version value={status.current} />
        </Property>
        <Property label="远端最新">
          <Version value={status.latest} />
        </Property>
        <Property label="检测源">
          <span>{status.source ?? "—"}</span>
          {status.sourceNote && <span className="ml-2 text-[13px] text-ink-3">{status.sourceNote}</span>}
        </Property>
        <Property label="上次检查">
          <LocalTime value={status.checkedAt} />
        </Property>
        {status.error && (
          <Property label="失败原因">
            <span className="text-danger">{status.error}</span>
          </Property>
        )}
      </div>

      {updating && (
        <Notice
          title={
            <>
              <Loader2 className="size-4 animate-spin text-ink-3 motion-reduce:animate-none" />
              <span role="status">{progress.phase === "pulling" ? "更新器正在拉取新镜像" : "OA 正在重启，等待服务恢复"}</span>
            </>
          }
        >
          {progress.slow ? "比平时久，可能是拉取镜像较慢。可以继续等待，也可以到飞牛 Docker 面板查看容器状态。" : "请不要关闭这个页面，恢复后会自动刷新。"}
        </Notice>
      )}
      {progress === "timeout" && (
        <Notice title="更新没有完成">
          当前运行的版本没有变化。请在飞牛 Docker 面板查看 <span className="font-mono">oa-suite</span> 与 <span className="font-mono">oa-updater</span> 的状态和日志，或在部署目录执行 <CopyCommand />
        </Notice>
      )}
      {status.state === "unconfigured" && (
        <Notice title="还没有配置检查更新">
          在部署目录的 <span className="font-mono">.env</span> 里填写 <span className="font-mono [overflow-wrap:anywhere]">OA_UPDATE_GHCR_TOKEN</span>（只读令牌）或{" "}
          <span className="font-mono [overflow-wrap:anywhere]">OA_UPDATE_FORGEJO_IMAGE</span>，然后重建容器。
        </Notice>
      )}
      {!status.updaterConfigured && (
        <Notice title="未接入自动更新器">
          <p>一键更新不可用。有新版本时可以用下面任一方式手动更新：</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            <li>在飞牛 Docker 面板找到 oa-suite，点「有新版本」旁的 ↑</li>
            <li>
              在部署目录执行 <CopyCommand />
            </li>
          </ul>
        </Notice>
      )}
    </Card>
  );
}
