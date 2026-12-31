"use client";

import { useState } from "react";

/**
 * 表单对话框的开关。DialogContent 关闭后，外层保存表单状态的组件并不卸载，
 * 把 round 用作它的 key，每次打开都从头填：不留下上次的凭据与「允许访问内网」。
 */
export function useFreshDialog() {
  const [open, setOpenState] = useState(false);
  const [round, setRound] = useState(0);
  const setOpen = (next: boolean) => {
    if (next) setRound((n) => n + 1);
    setOpenState(next);
  };
  return { open, setOpen, round };
}
