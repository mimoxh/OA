/**
 * 弹窗里有没有「没保存的改动」。表单不用自己上报：
 * - 输入框、下拉框、富文本、开关和带 aria-pressed 的按钮：用户改过、且和改之前不一样才算，改回原值不算；
 * - 其它自绘控件（成员选择、颜色、明细行…）：在根元素上用 data-form-value 写出当前值，和打开时比较；
 * - 搜索、筛选这类不会保存的输入：加 data-form-ignore。
 * 已从弹窗里移除的控件不算，所以提交后换成结果页就不再拦截。
 */
const CONTROL = 'input, textarea, select, [contenteditable="true"], [role="switch"], [role="checkbox"], [role="radio"], [aria-pressed]';
const TOGGLE = '[role="switch"], [role="checkbox"], [role="radio"], [aria-pressed]';
const DECLARED = "[data-form-value]";
const IGNORED = '[data-form-ignore], [type="search"], [type="file"], [type="hidden"], [readonly]';

/** 改动之前一定会先触发其中之一，此时控件还是旧值 */
const BEFORE_EDIT = ["pointerdown", "keydown", "beforeinput", "paste", "drop", "focusin"] as const;
const AFTER_EDIT = ["input", "change", "click"] as const;

function read(el: Element): string {
  const declared = el.getAttribute("data-form-value");
  if (declared !== null) return declared;
  if (el.matches(TOGGLE)) return `${el.getAttribute("aria-checked")}|${el.getAttribute("aria-pressed")}`;
  const field = el as HTMLInputElement;
  if (field.type === "checkbox" || field.type === "radio") return String(field.checked);
  return field.value ?? el.textContent ?? "";
}

export type UnsavedInput = { isDirty: () => boolean; dispose: () => void };

/** 连续两次点遮罩 / 按 Esc 算「确认放弃」的间隔 */
const DISCARD_WINDOW_MS = 4000;

/**
 * 弹窗里有没保存的内容时怎么关：
 * - cancel：只能点「取消」放弃；again：第一次提示，紧接着再来一次就关；discard：直接关；
 * - acknowledge：只显示一次的密钥 / 凭据，不管有没有改动都不关，必须点「我已保存」。
 */
export type UnsavedClose = "cancel" | "again" | "discard" | "acknowledge";

/** 点遮罩或按 Esc 时要不要拦下：返回提示语就拦，返回 null 就关闭 */
export function closeBlockHint(mode: UnsavedClose, dirty: boolean, sinceLastHintMs: number): string | null {
  if (mode === "acknowledge") return "请先保存凭据并点击「我已保存」";
  if (mode === "discard" || !dirty) return null;
  if (mode === "cancel") return "有未保存的内容，点「取消」可放弃";
  return sinceLastHintMs < DISCARD_WINDOW_MS ? null : "有未保存的内容，再点一次空白处或再按一次 Esc 放弃";
}

export function trackUnsavedInput(root: HTMLElement): UnsavedInput {
  const before = new Map<Element, string>();
  const edited = new Set<Element>();
  let interacted = false;

  const controlOf = (event: Event) => {
    const el = (event.target as Element | null)?.closest?.(CONTROL) ?? null;
    return el && !el.closest(IGNORED) ? el : null;
  };

  const onBefore = (event: Event) => {
    // 自动聚焦不是用户操作：之后异步填进来的初始值仍算「打开时的值」
    if (event.type !== "focusin") {
      for (const el of root.querySelectorAll(DECLARED)) if (!interacted || !before.has(el)) before.set(el, read(el));
      interacted = true;
    }
    const control = controlOf(event);
    if (control && !edited.has(control)) before.set(control, read(control));
  };

  const onAfter = (event: Event) => {
    const control = controlOf(event);
    if (control && (event.type !== "click" || control.matches(TOGGLE))) edited.add(control);
  };

  for (const type of BEFORE_EDIT) root.addEventListener(type, onBefore, true);
  for (const type of AFTER_EDIT) root.addEventListener(type, onAfter, true);

  return {
    isDirty: () => {
      for (const [el, value] of before) {
        if (el.isConnected && (edited.has(el) || el.matches(DECLARED)) && read(el) !== value) return true;
      }
      return false;
    },
    dispose: () => {
      for (const type of BEFORE_EDIT) root.removeEventListener(type, onBefore, true);
      for (const type of AFTER_EDIT) root.removeEventListener(type, onAfter, true);
    },
  };
}
