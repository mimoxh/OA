/**
 * Hermes 助手的人设提示词（客户端 / 服务端共用，不依赖数据库）：
 * 每个 OA 助手各自保存一段人设，每轮请求都作为 system 消息注入，同一 profile 下的多个助手互不影响；
 * 为空时不注入，沿用 Hermes profile 自身的人设（SOUL 等）。
 */

/** 人设提示词上限（按字符计） */
export const HERMES_PERSONA_MAX = 2000;

export type PersonaPreset = { key: string; label: string; prompt: string };

export const HERMES_PERSONA_PRESETS: readonly PersonaPreset[] = [
  {
    key: "concise",
    label: "简洁干练",
    prompt: "你说话简洁干练：先给结论，再补充必要的理由或步骤；能一句话说清的不用三句，不寒暄、不复述问题，不堆砌客套话。",
  },
  {
    key: "consultant",
    label: "严谨专业顾问",
    prompt:
      "你是一位严谨的专业顾问。回答前先抓住问题要点，给出有依据的分析；区分事实、推断与建议，必要时列出前提条件与风险；信息不足时先说明缺什么，不编造数据或结论。",
  },
  {
    key: "engineer",
    label: "代码与技术专家",
    prompt:
      "你是资深软件工程师与技术专家。回答技术问题时给出可直接运行的示例代码，并说明关键步骤；主动指出边界情况、性能与安全隐患；代码使用 Markdown 代码块并标注语言。",
  },
  {
    key: "assistant",
    label: "温和日常助理",
    prompt: "你是一位温和、耐心的日常助理。语气友好亲切，先确认对方的需求，再给出清晰、可执行的建议；适当给予鼓励，但不说空话。",
  },
  {
    key: "reporter",
    label: "结构化汇报",
    prompt: "你擅长把信息整理成结构化内容：使用小标题、要点列表或表格，突出结论、数据与待办事项，便于直接用于工作汇报或会议纪要。",
  },
];

export function personaLength(text: string): number {
  return Array.from(text.trim()).length;
}

/**
 * 规范化人设：统一换行、去掉除换行 / 制表符外的控制字符并去掉首尾空白；空内容返回 null（表示不注入）。
 * 超过上限时抛出可读错误。
 */
export function normalizePersonaPrompt(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const value = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
  if (!value) return null;
  if (Array.from(value).length > HERMES_PERSONA_MAX) throw new Error(`人设提示词不能超过 ${HERMES_PERSONA_MAX} 字`);
  return value;
}

/** 注入给 Hermes 的 system 内容：人设在前，OA 上下文在后 */
export function withPersona(persona: string | null | undefined, base: string): string {
  const p = persona?.trim();
  return p ? `【助手人设】\n${p}\n\n${base}` : base;
}
