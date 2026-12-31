"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Rocket } from "lucide-react";
import { startPublishedRunAction } from "@/app/(app)/workflows/actions";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { workflowHref } from "@/lib/workflow/href";
import { RunInputForm, type StartField } from "./run-input-form";

/** 手动运行当前生效的版本；没有要填的输入时也先确认，因为写操作会真正执行 */
export function PublishedRunButton({ workflowId, version, fields, className }: { workflowId: string; version: number; fields: readonly StartField[]; className?: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const start = async (input: Record<string, unknown>) => {
    const r = await run(() => startPublishedRunAction({ workflowId, input }), { refresh: false });
    if (!r.ok) return;
    setOpen(false);
    router.push(workflowHref(workflowId, r.data.id));
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button className={className} title="以你的身份运行已发布的版本" onClick={() => setOpen(true)} data-published-run>
        <Rocket className="size-3.5" />
        运行 <span className="font-mono">v{version}</span>
      </Button>
      {open && <RunInputForm title={`运行 v${version}`} description="以你的身份运行已发布的版本，写操作会真正执行；需要拍板的会先发给你确认。" fields={fields} pending={pending} texts={texts} onTexts={setTexts} onCancel={() => setOpen(false)} onSubmit={(input) => void start(input)} />}
    </Dialog>
  );
}
