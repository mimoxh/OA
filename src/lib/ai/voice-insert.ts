/**
 * 语音识别结果插入输入框的纯函数（浏览器组件与测试共用）：插在光标处，有选中文字时插在选区之后，
 * 永远不覆盖已有草稿；中英文混排时只在两侧都是英文 / 数字时补一个空格。
 */
export function insertTranscript(value: string, selStart: number | null | undefined, selEnd: number | null | undefined, text: string): { value: string; caret: number } {
  const t = text.trim();
  const len = value.length;
  const end = Math.max(0, Math.min(len, selEnd ?? selStart ?? len));
  if (!t) return { value, caret: end };
  const before = value.slice(0, end);
  const after = value.slice(end);
  const word = /[A-Za-z0-9]/;
  const lead = before && word.test(before[before.length - 1]) && word.test(t[0]) ? " " : "";
  const trail = after && word.test(after[0]) && word.test(t[t.length - 1]) ? " " : "";
  const inserted = `${lead}${t}${trail}`;
  return { value: before + inserted + after, caret: before.length + lead.length + t.length };
}

/** 录音时长上限（秒）：超过自动结束并识别 */
export const VOICE_MAX_SECONDS = 90;

export function formatVoiceSeconds(s: number): string {
  const v = Math.max(0, Math.floor(s));
  return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`;
}
