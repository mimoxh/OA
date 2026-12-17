"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { FileAudio, Loader2, Mic, Settings2, X } from "lucide-react";
import { toast } from "sonner";
import { AI_SERVICES_URL } from "@/lib/bots/settings-shared";
import { cn } from "@/lib/utils";
import { downmixAndResample, encodeWavPcm16, STT_SAMPLE_RATE } from "@/lib/ai/wav";
import { formatVoiceSeconds, insertTranscript, VOICE_MAX_SECONDS } from "@/lib/ai/voice-insert";

type CapabilityStatus = { canUse: boolean; STT: { available: boolean; model: string | null; providerName: string | null }; settingsUrl: string };

const STATUS_TTL_MS = 30_000;
let statusCache: { at: number; promise: Promise<CapabilityStatus | null> } | null = null;

function loadStatus(force = false): Promise<CapabilityStatus | null> {
  if (!force && statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.promise;
  const promise = fetch("/api/ai/capabilities", { cache: "no-store" })
    .then((r) => (r.ok ? (r.json() as Promise<CapabilityStatus>) : null))
    .catch(() => null);
  statusCache = { at: Date.now(), promise };
  return promise;
}

type Recorder = { stop: () => Promise<File>; cancel: () => void; level: () => number };

/** 首选：Web Audio 采集 PCM，在浏览器里重采样成 16 kHz 单声道 WAV（各家语音识别都能直接解码） */
async function startPcmRecorder(stream: MediaStream): Promise<Recorder> {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) throw new Error("no-audio-context");
  const ctx = new Ctx();
  if (ctx.state === "suspended") await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let level = 0;
  proc.onaudioprocess = (e) => {
    const data = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(data);
    let sum = 0;
    for (let i = 0; i < data.length; i += 16) sum += data[i] * data[i];
    level = Math.min(1, Math.sqrt(sum / Math.max(1, data.length / 16)) * 4);
  };
  source.connect(proc);
  // ScriptProcessor 需要连到 destination 才会触发回调；输出缓冲没有写入，所以不会回放声音
  proc.connect(ctx.destination);
  const close = () => {
    proc.onaudioprocess = null;
    source.disconnect();
    proc.disconnect();
    void ctx.close().catch(() => {});
  };
  return {
    level: () => level,
    cancel: close,
    stop: async () => {
      const rate = ctx.sampleRate;
      close();
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Float32Array(total);
      let off = 0;
      for (const c of chunks) {
        all.set(c, off);
        off += c.length;
      }
      const wav = encodeWavPcm16(downmixAndResample([all], rate, STT_SAMPLE_RATE), STT_SAMPLE_RATE);
      return new File([wav], "voice.wav", { type: "audio/wav" });
    },
  };
}

/** 兜底：MediaRecorder（webm / ogg / mp4，由服务端按文件头识别格式） */
function startMediaRecorder(stream: MediaStream): Recorder {
  if (typeof MediaRecorder === "undefined") throw new Error("no-media-recorder");
  const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported?.(m));
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const parts: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  rec.start(250);
  return {
    level: () => 0.5,
    cancel: () => {
      rec.ondataavailable = null;
      if (rec.state !== "inactive") rec.stop();
    },
    stop: () =>
      new Promise<File>((resolve) => {
        rec.onstop = () => {
          const type = (rec.mimeType || mime || "audio/webm").split(";")[0];
          const ext = type.includes("ogg") ? "ogg" : type.includes("mp4") ? "m4a" : "webm";
          resolve(new File(parts, `voice.${ext}`, { type }));
        };
        if (rec.state !== "inactive") rec.stop();
        else rec.onstop(new Event("stop"));
      }),
  };
}

type Phase =
  | { kind: "idle" }
  | { kind: "nomodel"; settingsUrl: string }
  | { kind: "recording"; startedAt: number }
  | { kind: "transcribing" }
  | { kind: "error"; message: string; allowFile: boolean };

function micErrorMessage(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "没有麦克风权限：请在浏览器地址栏允许使用麦克风，或选择本地音频文件识别";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "没有找到可用的麦克风，可以选择本地音频文件识别";
  if (name === "NotReadableError") return "麦克风被其他应用占用，可以稍后重试或选择本地音频文件识别";
  return "无法启动录音，可以选择本地音频文件识别";
}

/**
 * 多行输入框接入语音输入：识别结果插在光标处（从未聚焦过时追加到末尾），插入后恢复焦点与光标。
 *   const voice = useTextareaVoice(id, value, setValue);  <Textarea id={id} onFocus={voice.onFocus} … />  <VoiceInputButton onText={voice.onText} />
 */
export function useTextareaVoice(id: string, value: string, onChange: (v: string) => void) {
  const [touched, setTouched] = useState(false);
  const onText = (text: string) => {
    const el = document.getElementById(id) as HTMLTextAreaElement | null;
    const at = el && touched ? el : null;
    const r = insertTranscript(value, at?.selectionStart ?? value.length, at?.selectionEnd ?? value.length, text);
    onChange(r.value);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.setSelectionRange(r.caret, r.caret);
    });
  };
  return { onFocus: () => setTouched(true), onText };
}

export type VoiceInputProps = {
  /** 识别完成：由调用方插入到光标处（不覆盖已有草稿）并恢复焦点 */
  onText: (text: string) => void;
  disabled?: boolean;
  language?: string;
  className?: string;
  /** 录音条的定位（默认浮在最近的 relative 容器上方，与输入框同宽） */
  barClassName?: string;
};

/** 语音输入：录音 → /api/ai/audio/transcriptions → 文字。没有可用的语音识别模型时给出去设置的入口 */
export function VoiceInputButton({ onText, disabled, language, className, barClassName }: VoiceInputProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [visible, setVisible] = useState(true);
  const [now, setNow] = useState(0);
  const [level, setLevel] = useState(0);
  const recRef = useRef<Recorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const onTextRef = useRef(onText);
  useEffect(() => {
    onTextRef.current = onText;
  });

  useEffect(() => {
    let alive = true;
    void loadStatus().then((s) => {
      if (alive && s && !s.canUse) setVisible(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  const releaseStream = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  const upload = useCallback(
    async (file: File) => {
      setPhase({ kind: "transcribing" });
      const ac = new AbortController();
      abortRef.current = ac;
      try {
        const form = new FormData();
        form.append("file", file, file.name);
        if (language) form.append("language", language);
        const res = await fetch("/api/ai/audio/transcriptions", { method: "POST", body: form, signal: ac.signal });
        const json = (await res.json().catch(() => null)) as { text?: string; error?: string; code?: string; settingsUrl?: string } | null;
        if (!res.ok) {
          if (json?.code === "no_model") {
            statusCache = null;
            setPhase({ kind: "nomodel", settingsUrl: json.settingsUrl ?? AI_SERVICES_URL });
            return;
          }
          setPhase({ kind: "error", message: json?.error ?? `语音识别失败（${res.status}）`, allowFile: true });
          return;
        }
        const text = json?.text?.trim() ?? "";
        setPhase({ kind: "idle" });
        if (!text) toast.info("没有识别到文字，请靠近麦克风再说一次");
        else onTextRef.current(text);
      } catch (e) {
        if ((e as { name?: string })?.name === "AbortError") return setPhase({ kind: "idle" });
        setPhase({ kind: "error", message: "网络错误，语音识别请求没有完成", allowFile: true });
      } finally {
        abortRef.current = null;
      }
    },
    [language],
  );

  const finish = useCallback(async () => {
    const rec = recRef.current;
    recRef.current = null;
    if (!rec) return;
    let file: File;
    try {
      file = await rec.stop();
    } finally {
      releaseStream();
    }
    if (file.size <= 44) {
      setPhase({ kind: "error", message: "录音太短，请说完一句话后再点「完成识别」", allowFile: true });
      return;
    }
    await upload(file);
  }, [upload]);

  const cancel = useCallback(() => {
    recRef.current?.cancel();
    recRef.current = null;
    releaseStream();
    abortRef.current?.abort();
    setPhase({ kind: "idle" });
  }, []);

  // 录音计时、音量与 90 秒上限
  useEffect(() => {
    if (phase.kind !== "recording") return;
    const t = window.setInterval(() => {
      const n = Date.now();
      setNow(n);
      setLevel(recRef.current?.level() ?? 0);
      if (n - phase.startedAt >= VOICE_MAX_SECONDS * 1000) {
        toast.info(`已达到 ${VOICE_MAX_SECONDS} 秒上限，自动开始识别`);
        void finish();
      }
    }, 200);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("keydown", onKey);
    };
  }, [phase, finish, cancel]);

  // 卸载时释放麦克风
  useEffect(
    () => () => {
      recRef.current?.cancel();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      abortRef.current?.abort();
    },
    [],
  );

  const start = async () => {
    if (phase.kind === "recording") return void finish();
    if (phase.kind === "transcribing") return;
    const status = await loadStatus();
    if (status && !status.STT.available) {
      // 可能刚配置完：强制刷新一次再判断
      const fresh = await loadStatus(true);
      if (fresh && !fresh.STT.available) return setPhase({ kind: "nomodel", settingsUrl: fresh.settingsUrl });
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      return setPhase({
        kind: "error",
        message: window.isSecureContext ? "当前浏览器不支持录音，可以选择本地音频文件识别" : "当前页面不是 HTTPS，浏览器不允许使用麦克风；可以选择本地音频文件识别",
        allowFile: true,
      });
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      return setPhase({ kind: "error", message: micErrorMessage(e), allowFile: true });
    }
    streamRef.current = stream;
    try {
      recRef.current = await startPcmRecorder(stream).catch(() => startMediaRecorder(stream));
    } catch {
      releaseStream();
      return setPhase({ kind: "error", message: "当前浏览器不支持录音，可以选择本地音频文件识别", allowFile: true });
    }
    const t = Date.now();
    setNow(t);
    setPhase({ kind: "recording", startedAt: t });
  };

  if (!visible) return null;
  const recording = phase.kind === "recording";
  const busy = phase.kind === "transcribing";
  const seconds = recording ? (now - phase.startedAt) / 1000 : 0;

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept="audio/*,.wav,.webm,.m4a,.mp4,.mp3,.ogg"
        className="hidden"
        data-voice-file
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          if (f.size > 25 * 1024 * 1024) return void toast.error("音频文件不能超过 25 MB");
          void upload(f);
        }}
      />
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void start()}
        disabled={disabled || busy}
        className={cn(
          "rounded-md p-1.5 text-ink-2 hover:bg-hover disabled:opacity-50 pointer-coarse:p-2",
          recording && "bg-tag-red text-tag-red-ink hover:bg-tag-red",
          className,
        )}
        title={recording ? "完成录音并识别" : "语音输入"}
        aria-label={recording ? "完成录音并识别" : "语音输入"}
        aria-pressed={recording}
        data-voice-button={phase.kind}
      >
        {busy ? <Loader2 className="size-4 animate-spin" /> : <Mic className="size-4" />}
      </button>
      {phase.kind !== "idle" && (
        <div
          role="status"
          aria-live="polite"
          data-voice-bar={phase.kind}
          className={cn(
            "absolute inset-x-0 bottom-full z-20 mb-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 rounded-lg border border-line bg-white px-3 py-2 text-sm shadow-card",
            barClassName,
          )}
        >
          {recording && (
            <>
              <span className="relative flex size-2.5 shrink-0">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-[var(--dot-red)] opacity-75" />
                <span className="relative inline-flex size-2.5 rounded-full bg-[var(--dot-red)]" />
              </span>
              <span className="shrink-0 text-[13px] font-medium text-ink">正在录音</span>
              <span className="shrink-0 font-mono text-xs tabular-nums text-ink-3" data-voice-seconds>
                {formatVoiceSeconds(seconds)} / {formatVoiceSeconds(VOICE_MAX_SECONDS)}
              </span>
              <span className="flex h-5 min-w-0 flex-1 items-center gap-[3px] px-1" aria-hidden>
                {Array.from({ length: 16 }, (_, i) => {
                  const wave = Math.max(
                    18,
                    Math.min(
                      100,
                      (0.24 + level * 0.85) * 100 * (0.45 + 0.55 * Math.abs(Math.sin(i * 0.95 + seconds * 7.5))),
                    ),
                  );
                  return (
                    <span
                      key={i}
                      className="w-[3px] rounded-full bg-gradient-to-t from-[var(--glow-1)] to-[var(--glow-2)] transition-[height] duration-150"
                      style={{ height: `${wave}%` }}
                    />
                  );
                })}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                <button type="button" onClick={cancel} className="oa-btn-keycap h-7 rounded-[7px] px-2.5 text-[12.5px] font-medium text-ink-2">
                  取消
                </button>
                <button type="button" onClick={() => void finish()} className="oa-btn-obsidian h-7 rounded-[7px] px-2.5 text-[12.5px] font-medium">
                  完成识别
                </button>
              </span>
            </>
          )}
          {busy && (
            <>
              <Loader2 className="size-4 shrink-0 animate-spin text-[var(--glow-1)]" />
              <span className="oa-shimmer-text min-w-0 flex-1 text-[13px] font-medium">正在识别语音…</span>
              <button type="button" onClick={cancel} className="oa-btn-keycap h-7 shrink-0 rounded-[7px] px-2.5 text-[12.5px] font-medium text-ink-2">
                取消
              </button>
            </>
          )}
          {phase.kind === "nomodel" && (
            <>
              <Settings2 className="size-4 shrink-0 text-tag-orange-ink" />
              <span className="min-w-0 flex-1 text-xs leading-relaxed text-ink-2">
                还没有可用的语音识别模型。在「设置 → AI 模型服务」中添加语音识别模型（如 SenseVoice、Whisper）后即可语音输入，也可以请管理员设置系统默认。
              </span>
              <Link href={phase.settingsUrl} className="h-7 shrink-0 rounded-md bg-accent px-2.5 text-[13px] font-medium leading-7 text-white hover:bg-accent-hover">
                去设置
              </Link>
              <button type="button" onClick={() => setPhase({ kind: "idle" })} aria-label="关闭" className="shrink-0 rounded p-1 text-ink-3 hover:bg-hover">
                <X className="size-3.5" />
              </button>
            </>
          )}
          {phase.kind === "error" && (
            <>
              <span className="min-w-0 flex-1 basis-48 text-xs leading-relaxed text-danger">{phase.message}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                {phase.allowFile && (
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong px-2.5 text-[13px] text-ink-2 hover:bg-hover"
                  >
                    <FileAudio className="size-3.5" />
                    选择音频文件
                  </button>
                )}
                <button type="button" onClick={() => setPhase({ kind: "idle" })} aria-label="关闭" className="rounded p-1 text-ink-3 hover:bg-hover">
                  <X className="size-3.5" />
                </button>
              </span>
            </>
          )}
        </div>
      )}
    </>
  );
}
