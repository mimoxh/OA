/**
 * Orca v4 统一拍板协议（DecisionSet）纯模块：客户端与服务端共用，零 Prisma / next/* 依赖。
 *
 * 兼容三种输入形状：
 * 1. Orca 真实形状：`{ eventId?, context?, text?, gist?, decisions: [{ question, multi?, replies: [{ label, detail?, recommended? }] }] }`
 *    （同时忽略 Bridge 3.2.0 曾额外塞入的 null `label` / `description` 字段）；
 * 2. 旧臆造/扁平形状：`{ text?, question?, decisions|options: [{ label, description|detail?, recommended? }] }`；
 * 3. OA 规划问题数组：`[{ id, question, options: [{ label, detail?, recommended? }], multi? }]`。
 */
import { sanitizeOrcaText } from "../redact";

export type DecisionOption = {
  label: string;
  detail: string | null;
  recommended: boolean;
};

export type DecisionQuestion = {
  id: string;
  prompt: string;
  multi: boolean;
  options: DecisionOption[];
};

export type DecisionSet = {
  /** Orca 提问事件 id，用于判断「问题是否已变」 */
  eventId: string | null;
  /** 背景说明（Markdown） */
  context: string;
  /** 子问题列表；可为空（只有背景、需要自由回答） */
  questions: DecisionQuestion[];
};

export const MIN_DECISION_REPLY_BRIDGE_VERSION = "3.3.0";

function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw || typeof raw !== "string") return null;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 判断节点上报的 Bridge 版本是否不低于最低要求（如 3.3.0）。 */
export function isBridgeVersionAtLeast(
  version: string | null | undefined,
  minVersion = MIN_DECISION_REPLY_BRIDGE_VERSION,
): boolean {
  const cur = parseSemver(version);
  const req = parseSemver(minVersion);
  if (!cur || !req) return false;
  if (cur[0] !== req[0]) return cur[0] > req[0];
  if (cur[1] !== req[1]) return cur[1] > req[1];
  return cur[2] >= req[2];
}

function cleanStr(v: unknown, maxLen: number): string {
  if (typeof v !== "string") return "";
  return sanitizeOrcaText(v).trim().slice(0, maxLen);
}

function cleanOptDetail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = sanitizeOrcaText(v).trim().slice(0, 1000);
  return s || null;
}

function normalizeOptions(raw: unknown): DecisionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: DecisionOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const label = cleanStr(o.label ?? o.title, 240);
    if (!label) continue;
    out.push({
      label,
      detail: cleanOptDetail(o.detail ?? o.description),
      recommended: o.recommended === true,
    });
    if (out.length >= 12) break;
  }
  return out;
}

function isStructuredDecisionEntry(d: unknown): d is Record<string, unknown> {
  if (!d || typeof d !== "object" || Array.isArray(d)) return false;
  const obj = d as Record<string, unknown>;
  return (
    Array.isArray(obj.replies) ||
    Array.isArray(obj.options) ||
    typeof obj.question === "string" ||
    typeof obj.prompt === "string"
  );
}

function parseStructuredQuestions(raw: unknown[]): DecisionQuestion[] {
  const out: DecisionQuestion[] = [];
  for (let i = 0; i < raw.length && out.length < 20; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const d = entry as Record<string, unknown>;
    const prompt = cleanStr(d.question ?? d.prompt, 1000);
    const options = normalizeOptions(Array.isArray(d.replies) ? d.replies : d.options);
    if (!prompt && options.length === 0) continue;
    const id = typeof d.id === "string" && d.id.trim() ? d.id.trim().slice(0, 64) : `q_${out.length + 1}`;
    out.push({
      id,
      prompt,
      multi: d.multi === true,
      options,
    });
  }
  return out;
}

function renderDecisionBlockText(questions: DecisionQuestion[]): string {
  return questions
    .map((q, idx) => {
      const header = questions.length === 1 ? q.prompt : `${idx + 1}. ${q.prompt}`;
      const optLines = q.options.map((opt) => {
        const rec = opt.recommended ? " (recommended)" : "";
        const det = opt.detail ? `: ${opt.detail}` : "";
        return `   - ${opt.label}${rec}${det}`;
      });
      return [header, ...optLines].filter(Boolean).join("\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

function normLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function firstLinePlainText(prompt: string): string {
  const line = prompt
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return "";
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

/**
 * 按 Orca `botItemAskText` 拼接规则从 `text` 尾部精准剥离决策块，还原背景 Markdown。
 * 依次尝试：① 精确尾部匹配；② 空白归一逐行匹配；③ 首题首行截断（兼容 text 被截到 4000 字的场景）。
 * 均无法定位时返回 null，由调用方回退到完整 `text`。
 */
export function stripDecisionBlock(text: string, decisions: unknown[]): string | null {
  if (!text || !Array.isArray(decisions) || decisions.length === 0) return null;
  const structured = decisions.some(isStructuredDecisionEntry);
  if (!structured) return null;
  const questions = parseStructuredQuestions(decisions);
  if (questions.length === 0) return null;

  const normText = text.replace(/\r\n/g, "\n").trimEnd();
  if (!normText) return null;

  // 1) 精确尾部匹配（兼容有无前后空行，以及原文本身就是决策块的情况）
  const block = renderDecisionBlockText(questions);
  if (block) {
    if (normText === block) return "";
    if (normText.endsWith(`\n\n${block}`)) {
      return normText.slice(0, normText.length - block.length - 2).trimEnd();
    }
    if (normText.endsWith(`\n${block}`)) {
      return normText.slice(0, normText.length - block.length - 1).trimEnd();
    }
  }

  // 2) 空白归一后从尾部逐行匹配（应对脱敏替换、缩进 2/3 空格或空行差异）
  const origLines = normText.split("\n");
  const blockLines = block
    .split("\n")
    .map(normLine)
    .filter(Boolean);
  const nonEmptyOrig: { idx: number; norm: string }[] = [];
  for (let i = 0; i < origLines.length; i++) {
    const n = normLine(origLines[i]);
    if (n) nonEmptyOrig.push({ idx: i, norm: n });
  }
  if (blockLines.length > 0 && nonEmptyOrig.length >= blockLines.length) {
    const tail = nonEmptyOrig.slice(nonEmptyOrig.length - blockLines.length);
    const exactNormMatch = tail.every((t, i) => t.norm === blockLines[i]);
    if (exactNormMatch) {
      return origLines.slice(0, tail[0].idx).join("\n").trimEnd();
    }
  }

  // 3) 用第一个子问题的首行定位决策块起点并截断（应对 text 被截到 4000 字或脱敏导致细节差异）
  const firstPromptLine = normLine(questions[0].prompt.replace(/\r\n/g, "\n").split("\n").find((l) => l.trim()) ?? "");
  if (firstPromptLine) {
    const expectedLine = questions.length > 1 ? `1. ${firstPromptLine}` : firstPromptLine;
    const altLine = questions.length > 1 ? firstPromptLine : `1. ${firstPromptLine}`;
    for (let i = origLines.length - 1; i >= 0; i--) {
      const cur = normLine(origLines[i]);
      if (cur !== expectedLine && cur !== altLine) continue;
      const precededByBreak = i === 0 || origLines[i - 1].trim() === "";
      const nextNonEmpty = origLines.slice(i + 1, i + 4).find((l) => l.trim());
      const followedByOption = !!nextNonEmpty && /^\s*-\s+/.test(nextNonEmpty);
      if (precededByBreak || followedByOption) {
        return origLines.slice(0, i).join("\n").trimEnd();
      }
    }
  }

  return null;
}

/** 将 Orca `questionJson` / 对象 / OA 规划问题数组统一归一为 `DecisionSet`。 */
export function normalizeDecision(raw: unknown): DecisionSet | null {
  if (raw === null || raw === undefined) return null;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { eventId: null, context: sanitizeOrcaText(trimmed), questions: [] };
    }
  }

  // 形状 3：OA 规划问题数组 [{ id, question, options, multi }]
  if (Array.isArray(parsed)) {
    const questions = parseStructuredQuestions(parsed);
    if (questions.length === 0) return null;
    return { eventId: null, context: "", questions };
  }

  if (!parsed || typeof parsed !== "object") return null;
  const q = parsed as Record<string, unknown>;
  const eventId =
    typeof q.eventId === "string" && q.eventId.trim()
      ? q.eventId.trim().slice(0, 120)
      : typeof q.id === "string" && q.id.trim()
        ? q.id.trim().slice(0, 120)
        : null;

  const rawList: unknown[] = Array.isArray(q.decisions)
    ? q.decisions
    : Array.isArray(q.questions)
      ? q.questions
      : Array.isArray(q.options)
        ? q.options
        : [];

  let questions: DecisionQuestion[] = [];
  let isStructured = false;

  if (rawList.length > 0) {
    if (Array.isArray(q.questions) || rawList.some(isStructuredDecisionEntry)) {
      // 形状 1：Orca 真实形状（decisions[] 是子问题数组，选项在 replies[]）
      isStructured = true;
      questions = parseStructuredQuestions(rawList);
    } else {
      // 形状 2：旧臆造/扁平形状（decisions[] 或 options[] 元素只有 label）
      const flatOptions = normalizeOptions(rawList);
      if (flatOptions.length > 0) {
        questions = [
          {
            id: "q_1",
            prompt: "",
            multi: q.multi === true,
            options: flatOptions,
          },
        ];
      }
    }
  }

  // 背景 context 取值顺序：1. question.context -> 2~4. stripDecisionBlock(text, decisions) -> 5. 完整 text/question/gist
  let context = "";
  if (typeof q.context === "string" && q.context.trim()) {
    context = sanitizeOrcaText(q.context).trim();
  } else {
    const rawText =
      typeof q.text === "string" && q.text.trim()
        ? q.text
        : typeof q.question === "string" && q.question.trim()
          ? q.question
          : typeof q.gist === "string" && q.gist.trim()
            ? q.gist
            : "";
    if (rawText) {
      if (isStructured && questions.length > 0) {
        const stripped = stripDecisionBlock(rawText, rawList);
        context = stripped !== null ? sanitizeOrcaText(stripped).trim() : sanitizeOrcaText(rawText).trim();
      } else {
        context = sanitizeOrcaText(rawText).trim();
      }
    }
  }

  if (!context && questions.length === 0) return null;
  return { eventId, context, questions };
}

/**
 * 格式化统一拍板答案文本（送入 Bot 会话，不做不可信围栏包裹、不加「选择方案：」前缀）：
 * - 单子问题：直接输出 `<label>`（多选用 `, ` 连接）；
 * - 多子问题：每行 `<子问题首行纯文本> → <label>`，未选写 `（暂不回答）`；
 * - 自由补充另起一段，文末附提交人签名，全量过 `sanitizeOrcaText` 并限 6000 字。
 */
export function formatDecisionAnswer(input: {
  itemNumber: number | null;
  itemTitle: string | null;
  set: DecisionSet;
  picks: Record<string, string[]>;
  note?: string;
  submittedBy?: string;
}): string {
  const numPart = input.itemNumber != null ? `Item #${input.itemNumber}` : "Item";
  const cleanTitle = input.itemTitle
    ? sanitizeOrcaText(input.itemTitle).replace(/\s+/g, " ").trim().slice(0, 60)
    : "";
  const header = cleanTitle ? `【OA 拍板】${numPart}「${cleanTitle}」` : `【OA 拍板】${numPart}`;

  const answerLines: string[] = [];
  const questions = input.set.questions;
  if (questions.length === 1) {
    const q = questions[0];
    const chosen = (input.picks[q.id] ?? []).map((s) => sanitizeOrcaText(s).trim()).filter(Boolean);
    if (chosen.length > 0) answerLines.push(chosen.join(", "));
  } else if (questions.length > 1) {
    for (const q of questions) {
      const label = firstLinePlainText(q.prompt) || q.id;
      const chosen = (input.picks[q.id] ?? []).map((s) => sanitizeOrcaText(s).trim()).filter(Boolean);
      answerLines.push(chosen.length > 0 ? `${label} → ${chosen.join(", ")}` : `${label} →（暂不回答）`);
    }
  }

  const topBlock = [header, ...answerLines].join("\n");
  const cleanNote = input.note ? sanitizeOrcaText(input.note).trim().slice(0, 4000) : "";
  const sections = cleanNote ? [topBlock, cleanNote] : [topBlock];
  let out = sections.join("\n\n");
  const cleanBy = input.submittedBy ? sanitizeOrcaText(input.submittedBy).trim().slice(0, 60) : "";
  if (cleanBy) out += `\n—— 由 ${cleanBy} 在 OA 提交`;
  return sanitizeOrcaText(out).slice(0, 6000);
}

/** 过渡兼容：将 DecisionSet 投影为旧组件使用的 questions 形状（已还原真实子问题与选项）。 */
export function decisionToLegacyQuestions(
  set: DecisionSet | null,
): { id: string | null; text: string; options: { label: string; description: string | null; recommended: boolean }[] }[] {
  if (!set) return [];
  if (set.questions.length === 0) {
    if (!set.context) return [];
    return [{ id: set.eventId, text: set.context, options: [] }];
  }
  return set.questions.map((q) => ({
    id: q.id,
    text: q.prompt || set.context || "需要你拍板",
    options: q.options.map((o) => ({
      label: o.label,
      description: o.detail,
      recommended: o.recommended,
    })),
  }));
}
