/** 搜索栏与两侧的间距，和顶栏的 md:has-data-topbar-search:gap-2 一致 */
const GAP = 8;
const MAX = 400;
const MIN = 220;
/** 收成图标时的宽度 */
const ICON = 34;

/**
 * 搜索栏在顶栏正中时能用的宽度。两侧留一样宽，按较宽的一侧算；标题过长时搜索栏先收到最小宽度，再由标题截断。
 * 右侧按钮不能截断，放不下最小宽度就收成图标。bar：顶栏内容宽；title、actions：两侧内容的自然宽度。
 */
export function fitSearchWidth(bar: number, title: number, actions: number): number {
  const beside = (side: number) => Math.floor(bar - 2 * (side + GAP));
  const room = beside(actions);
  if (room < MIN) return ICON;
  return Math.min(MAX, room, Math.max(MIN, beside(title)));
}

/**
 * 量出标题和按钮的宽度，把搜索栏宽度写到它的 --search-w，尺寸变化时重算；返回停止函数。
 * 放不下时先让顶栏进入 data-compact（AI Studio 按钮只留图标），还放不下才收成图标。
 */
export function trackSearchWidth(slot: HTMLElement): (() => void) | undefined {
  const bar = slot.parentElement;
  const title = slot.previousElementSibling;
  const actions = slot.nextElementSibling;
  if (!bar || !(title instanceof HTMLElement) || !(actions instanceof HTMLElement)) return;
  const measure = () => {
    // 点开后两侧藏起来了，量不到；手机上不显示搜索栏
    if ("searchExpanded" in slot.dataset || !slot.offsetWidth) return;
    const { paddingLeft, paddingRight } = getComputedStyle(bar);
    const inner = bar.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    title.style.width = "max-content";
    const titleWidth = title.getBoundingClientRect().width;
    title.style.width = "";
    const fit = () => fitSearchWidth(inner, titleWidth, actions.getBoundingClientRect().width);
    delete bar.dataset.compact;
    let width = fit();
    if (width === ICON) {
      bar.dataset.compact = "";
      width = fit();
    }
    slot.style.setProperty("--search-w", `${width}px`);
  };
  measure();
  const observer = new ResizeObserver(measure);
  for (const el of [bar, title, actions]) observer.observe(el);
  return () => observer.disconnect();
}
