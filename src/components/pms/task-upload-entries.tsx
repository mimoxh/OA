"use client";

/** 「选择文件」与「点击此处粘贴」两个直传入口，附件面板和新建任务草稿条共用。外层容器负责接 onPaste */
import { useRef, useState } from "react";
import { ClipboardPaste, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { readClipboardFiles } from "@/lib/clipboard";
import { UPLOAD_ACCEPT } from "@/lib/docs/upload-formats";

export function TaskUploadEntries({ onFiles, disabled }: { onFiles: (files: File[]) => void; disabled?: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const pasteRef = useRef<HTMLButtonElement>(null);
  const reading = useRef(false);
  /** 读不到剪贴板里的文件时，请用户自己按快捷键：焦点还在按钮上，粘贴事件会冒泡到外层容器 */
  const [askShortcut, setAskShortcut] = useState(false);

  const paste = async () => {
    // Safari 点击按钮不会让它获得焦点
    pasteRef.current?.focus();
    if (reading.current) return;
    reading.current = true;
    const result = await readClipboardFiles();
    reading.current = false;
    if (!pasteRef.current) return;
    if (result.status === "ok") {
      setAskShortcut(false);
      onFiles(result.files);
    } else {
      pasteRef.current.focus();
      setAskShortcut(true);
    }
  };

  return (
    <>
      <Button size="xs" disabled={disabled} onClick={() => inputRef.current?.click()} data-task-upload-choose>
        <FolderOpen className="size-3.5" />
        选择文件
      </Button>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={UPLOAD_ACCEPT}
        className="hidden"
        data-form-ignore
        data-task-upload-input
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
      <Button
        ref={pasteRef}
        size="xs"
        disabled={disabled}
        onClick={() => void paste()}
        onPaste={() => setAskShortcut(false)}
        onBlur={() => setAskShortcut(false)}
        title="粘贴截图或复制的文件"
        data-task-upload-paste
      >
        <ClipboardPaste className="size-3.5" />
        <span aria-live="polite">
          {askShortcut ? (
            <>
              请按 <kbd className="font-mono">Ctrl/Cmd+V</kbd> 粘贴
            </>
          ) : (
            "点击此处粘贴"
          )}
        </span>
      </Button>
    </>
  );
}
