import { CONTACT_REMARK_MAX } from "./types";

// 客户端与服务端共用的备注文本规则：保存前预览（计数、超长、清除）与服务端校验保持一致
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g;

/** 去掉控制 / 零宽字符，连续空白压成一个空格并去掉首尾空白；不校验长度 */
export function cleanContactRemark(raw: string): string {
  return raw.replace(INVISIBLE, " ").replace(/\s+/g, " ").trim();
}

export type RemarkDraft = {
  /** 规范化后将要保存的备注；空串表示清除 */
  value: string;
  /** 按字符计数（emoji 记 1 个） */
  count: number;
  tooLong: boolean;
  /** 保存即清除备注（恢复显示原名） */
  clears: boolean;
  /** 与当前备注相同，无需请求 */
  unchanged: boolean;
};

export function remarkDraft(input: string, current: string | null | undefined): RemarkDraft {
  const value = cleanContactRemark(input);
  const count = Array.from(value).length;
  return { value, count, tooLong: count > CONTACT_REMARK_MAX, clears: !value, unchanged: value === (current ?? "") };
}

/** 行内编辑框的按键意图：Enter 保存、Esc 取消；输入法组字中的 Enter 不算保存 */
export function remarkKeyIntent(e: { key: string; isComposing?: boolean; keyCode?: number }): "save" | "cancel" | null {
  if (e.isComposing || e.keyCode === 229) return null;
  if (e.key === "Enter") return "save";
  if (e.key === "Escape") return "cancel";
  return null;
}
