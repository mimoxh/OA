"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { PROFILE_BG_ACCEPT, PROFILE_BG_MAX_BYTES, PROFILE_BG_SIZE_ERROR, PROFILE_BG_PRESETS } from "@/lib/profile-background/model";
import type { appearance } from "@/lib/profile-background/appearance";

type Settings = Awaited<ReturnType<typeof appearance>>;
const options = [{ key: "white", label: "纯白" }, ...PROFILE_BG_PRESETS.slice(0, 4)];
const paint = (value: string) =>
  value.startsWith("/") ? `url("${value}") center/cover` : value === "white" ? "var(--surface-app)" : `var(--profile-bg-${value})`;

export function Wallpaper({ settings }: { settings: Settings }) {
  const [failed, setFailed] = useState<string[]>([]);
  const value = [settings.active, settings.shared, "white"].find((v) => !failed.includes(v))!;
  useEffect(() => {
    if (!value.startsWith("/")) return;
    const image = new Image();
    image.onerror = () => setFailed((prev) => [...prev, value]);
    image.src = value;
    return () => {
      image.onerror = null;
    };
  }, [value]);
  return (
    <div
      aria-hidden
      className="oa-wallpaper fixed inset-0 pointer-events-none"
      data-custom={value !== "white"}
      style={{ background: paint(value) }}
    ></div>
  );
}

export function AppearanceDialog({ settings, id, admin }: { settings: Settings; id: string; admin: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(target: string, choice?: string | File) {
    if (choice instanceof File && choice.size > PROFILE_BG_MAX_BYTES) return setError(PROFILE_BG_SIZE_ERROR);
    setBusy(true);
    setError("");
    try {
      const suffix = choice instanceof File ? "?name=" + encodeURIComponent(choice.name) : "";
      const res = await fetch("/api/appearance/" + encodeURIComponent(target) + suffix, {
        method: !choice ? "DELETE" : typeof choice === "string" ? "PUT" : "POST",
        body: typeof choice === "string" ? JSON.stringify({ preset: choice }) : choice,
      });
      if (!res.ok) throw new Error((await res.json()).error || "保存失败");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }
  function layer(target: string, label: string, value: string | null, editable: boolean) {
    return (
      <fieldset disabled={busy || !editable} className="min-w-0 space-y-3">
        <legend className="font-medium">
          {label} · {value ? (options.find((o) => o.key === value)?.label ?? "上传图片") : "跟随全员默认"}
        </legend>
        <div className="h-16 rounded-lg border border-line" style={{ background: paint(value ?? settings.shared) }} />
        {editable && (
          <>
            <div className="grid grid-cols-5 gap-2">
              {options.map((o) => (
                <button
                  type="button"
                  key={o.key}
                  aria-pressed={value === o.key}
                  onClick={() => save(target, o.key)}
                  className="rounded-md p-1 text-xs aria-pressed:bg-active"
                >
                  <span className="mb-1 block h-7 rounded border border-line" style={{ background: paint(o.key) }} />
                  {o.label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="oa-btn-keycap relative cursor-pointer overflow-hidden rounded-md px-3 py-2 text-xs focus-within:ring">
                上传图片
                <input
                  type="file"
                  className="absolute inset-0 w-full opacity-0"
                  accept={PROFILE_BG_ACCEPT}
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    if (file) void save(target, file);
                    e.currentTarget.value = "";
                  }}
                />
              </label>
              <Button onClick={() => save(target)}>{target === id ? "跟随全员默认" : "恢复出厂纯白"}</Button>
            </div>
          </>
        )}
      </fieldset>
    );
  }
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="primary">背景与外观</Button>
      </DialogTrigger>
      <DialogContent title="背景与外观" description="选择后立即保存。个人背景优先，未设置时跟随全员默认。支持 PNG / JPG，最大 100 MB。">
        <div className="space-y-5">
          {layer(id, "我的背景", settings.personal, true)}
          {layer("default", "全员默认", settings.shared, admin)}
          <p role="status" className="text-sm text-ink-2">
            {busy ? "正在保存…" : error}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
