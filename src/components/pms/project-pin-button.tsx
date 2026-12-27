"use client";

import { Pin, PinOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAction } from "@/components/ui/use-action";
import { setRailPin } from "@/app/(app)/work/actions";

type ProjectPinProps = { projectId: string; name: string; pinned: boolean };

/** 把项目固定到左侧导航栏，或者取消；按钮和菜单项共用 */
export function useProjectPin({ projectId, name, pinned }: ProjectPinProps) {
  const { run, pending } = useAction();
  const toggle = () =>
    void run(() => setRailPin(`project:${projectId}`, !pinned), {
      success: pinned ? `已从侧边栏移除「${name}」` : `已将「${name}」固定到侧边栏`,
    });
  return { label: pinned ? "取消固定" : "固定到侧边栏", pending, toggle };
}

export function ProjectPinButton(props: ProjectPinProps) {
  const { pinned } = props;
  const { label, pending, toggle } = useProjectPin(props);
  return (
    <Button variant="ghost" loading={pending} aria-pressed={pinned} title={pinned ? "从侧边栏移除" : "固定到侧边栏"} onClick={toggle}>
      {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
      {label}
    </Button>
  );
}
