/** 聊天里文字气泡的最大宽度；内嵌卡片按同一上限铺满，两者才对得齐。手机上由气泡列限宽 */
export const BUBBLE_MAX_WIDTH = "max-w-[min(760px,100%)] max-md:max-w-full";

/** 内嵌卡片的宽度；fluid：铺满所在容器（AI Studio 侧栏等窄列） */
export const cardWidth = (fluid = false) => (fluid ? "w-full" : `w-[760px] ${BUBBLE_MAX_WIDTH}`);
