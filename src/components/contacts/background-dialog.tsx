"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, ImagePlus, Palette } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import {
  PROFILE_BG_ACCEPT,
  PROFILE_BG_MAX_BYTES,
  PROFILE_BG_PRESETS,
  PROFILE_BG_SIZE_ERROR,
  PROFILE_BG_TYPE_ERROR,
  profileBgMimeOfName,
  type ProfileBackground,
} from "@/lib/profile-background/model";
import { cn } from "@/lib/utils";

type Reply = { ok: boolean; error?: string };

const FAILED = "保存失败，请稍后重试";
const parseReply = (ok: boolean, text: string): Reply => {
  try {
    return { ok, error: ok ? undefined : ((JSON.parse(text) as { error?: string }).error ?? FAILED) };
  } catch {
    return { ok, error: FAILED };
  }
};

/** 用 XHR 而不是 fetch：大图要显示上传进度 */
function uploadImage(url: string, file: File, type: string, request: XMLHttpRequest, onProgress: (percent: number) => void) {
  return new Promise<Reply | null>((resolve) => {
    request.open("POST", `${url}?name=${encodeURIComponent(file.name)}`);
    request.setRequestHeader("Content-Type", type);
    request.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    request.onload = () => resolve(parseReply(request.status >= 200 && request.status < 300, request.responseText));
    request.onerror = () => resolve({ ok: false, error: "网络中断，上传没有完成" });
    request.onabort = () => resolve(null);
    request.send(file);
  });
}

/** 个性化背景设置：选一个预设或上传图片，立即生效，所有同事看到的都是它 */
export function ProfileBackgroundDialog({ userId, background }: { userId: string; background: ProfileBackground }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const uploading = useRef<XMLHttpRequest | null>(null);
  const url = `/api/users/${encodeURIComponent(userId)}/background`;

  const finish = (reply: Reply | null, success: string) => {
    setBusy(false);
    setProgress(null);
    if (!reply) return;
    if (!reply.ok) {
      toast.error(reply.error ?? FAILED);
      return;
    }
    toast.success(success);
    router.refresh();
  };

  const send = async (init: RequestInit, success: string) => {
    setBusy(true);
    const reply = await fetch(url, init).then(
      async (res) => parseReply(res.ok, await res.text()),
      () => ({ ok: false, error: "网络连接失败，请稍后重试" }),
    );
    finish(reply, success);
  };

  const pick = async (file: File | undefined) => {
    if (!file) return;
    const type = profileBgMimeOfName(file.name);
    if (!type) {
      toast.error(PROFILE_BG_TYPE_ERROR);
      return;
    }
    if (file.size > PROFILE_BG_MAX_BYTES) {
      toast.error(PROFILE_BG_SIZE_ERROR);
      return;
    }
    setBusy(true);
    setProgress(0);
    const request = (uploading.current = new XMLHttpRequest());
    const reply = await uploadImage(url, file, type, request, setProgress);
    uploading.current = null;
    finish(reply, "背景已更新");
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) uploading.current?.abort();
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" data-profile-bg-open>
          <Palette className="size-3.5" />
          个性化背景
        </Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title="个性化背景"
        description="同事打开你的资料时，看到的就是这里选的背景。"
        footer={
          <Button disabled={busy || !background} onClick={() => void send({ method: "DELETE" }, "已恢复默认背景")} data-profile-bg-clear>
            恢复默认
          </Button>
        }
      >
        <div className="grid grid-cols-4 gap-2.5 py-1" role="radiogroup" aria-label="预设背景">
          {PROFILE_BG_PRESETS.map((p) => {
            const active = background?.type === "preset" && background.key === p.key;
            return (
              <button
                key={p.key}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy}
                data-profile-bg-preset={p.key}
                onClick={() => void send({ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preset: p.key }) }, "背景已更新")}
                className="group/preset min-w-0 text-center text-[12.5px] text-ink-2 outline-none disabled:opacity-50"
              >
                <span
                  className={cn(
                    "relative block h-14 w-full rounded-[8px] border border-line-strong group-focus-visible/preset:outline-2 group-focus-visible/preset:outline-offset-2 group-focus-visible/preset:outline-ink/35",
                    active && "outline-2 outline-offset-2 outline-ink",
                  )}
                  style={{ backgroundImage: `var(--profile-bg-${p.key})` }}
                >
                  {active && (
                    <span className="absolute right-1 top-1 flex size-4 items-center justify-center rounded-full bg-ink text-canvas">
                      <Check className="size-3" />
                    </span>
                  )}
                </span>
                <span className="mt-1.5 block truncate">{p.label}</span>
              </button>
            );
          })}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-3">
          <input
            ref={fileRef}
            type="file"
            accept={PROFILE_BG_ACCEPT}
            hidden
            data-profile-bg-file
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              void pick(file);
            }}
          />
          <Button disabled={busy} onClick={() => fileRef.current?.click()}>
            <ImagePlus className="size-3.5" />
            {background?.type === "image" ? "换一张图片" : "上传图片"}
          </Button>
          {progress === null ? (
            <span className="min-w-0 flex-1 text-[12.5px] text-ink-3">PNG 或 JPG，最大 100 MB</span>
          ) : (
            <span className="flex min-w-0 flex-1 items-center gap-2 text-[12.5px] text-ink-2" role="status">
              <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-sunken">
                <span className="block h-full rounded-full bg-ink" style={{ width: `${progress}%` }} />
              </span>
              <span className="shrink-0 font-mono text-[12px] tabular-nums">{progress}%</span>
              <button type="button" onClick={() => uploading.current?.abort()} className="shrink-0 text-ink-3 hover:text-ink">
                取消
              </button>
            </span>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
