import type { PanelResize } from "@/components/shell/panel-resize";

/** /messages 会话列表面板的拖拽规格：默认 256（与既有 w-[256px] 一致），220–480 之间可调，右侧聊天至少留 400 */
export const MESSAGE_LIST_PANEL: PanelResize = {
  storageKey: "oa.im.listWidth",
  label: "调整会话列表宽度",
  defaultWidth: 256,
  minWidth: 220,
  maxWidth: 480,
  minContentWidth: 400,
};
