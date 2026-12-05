/**
 * 多步复合执行计划（AiActionPlan）的共享常量与纯函数（客户端 / 服务端共用，不依赖数据库与 next/*）：
 * 计划 / 步骤状态文案，以及后续步骤引用前序步骤产出的占位解析（{{$step.N.字段}}，N 从 0 开始）。
 */
import { AI_ACTION_OUTPUTS, type AiActionName } from "./catalog";

export const PLAN_MIN_STEPS = 2;
export const PLAN_MAX_STEPS = 8;

export const PLAN_STATUSES = ["PENDING", "RUNNING", "COMPLETED", "PARTIAL_FAILED", "CANCELED"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PLAN_STEP_STATUSES = ["pending", "running", "succeeded", "failed", "skipped", "canceled", "undone"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

type Color = "blue" | "green" | "red" | "gray" | "orange";

export const PLAN_STATUS_META: Record<PlanStatus, { label: string; color: Color }> = {
  PENDING: { label: "待批准", color: "blue" },
  RUNNING: { label: "执行中", color: "orange" },
  COMPLETED: { label: "已完成", color: "green" },
  PARTIAL_FAILED: { label: "部分失败", color: "red" },
  CANCELED: { label: "已终止", color: "gray" },
};

export const PLAN_STEP_STATUS_META: Record<PlanStepStatus, { label: string; color: Color }> = {
  pending: { label: "待执行", color: "gray" },
  running: { label: "执行中", color: "orange" },
  succeeded: { label: "成功", color: "green" },
  failed: { label: "失败", color: "red" },
  skipped: { label: "已跳过", color: "gray" },
  canceled: { label: "已终止", color: "gray" },
  undone: { label: "已撤销", color: "gray" },
};

/** 一个占位引用：第 step 步（从 0 开始）的 field 字段 */
export type StepRef = { step: number; field: string };

const REF = String.raw`\$step(?:\.(\d+)|\[(\d+)\])\.([A-Za-z_][A-Za-z0-9_]*)`;
/** {{$step.0.id}} / {{ $step[0].documentId }}，可嵌在任意字符串中 */
const TEMPLATE_RE = () => new RegExp(String.raw`\{\{\s*${REF}\s*\}\}`, "g");
/** 整个字符串就是一个引用：$step.0.id / $step[0].projectId */
const BARE_RE = new RegExp(String.raw`^\s*${REF}\s*$`);

const toRef = (m: RegExpExecArray | RegExpMatchArray): StepRef => ({ step: Number(m[1] ?? m[2]), field: m[3] });

function refsInString(s: string): StepRef[] {
  const bare = BARE_RE.exec(s);
  if (bare) return [toRef(bare)];
  return [...s.matchAll(TEMPLATE_RE())].map(toRef);
}

/** 深度扫描参数中的全部占位引用（对象 / 数组里的字符串） */
export function findStepRefs(value: unknown): StepRef[] {
  if (typeof value === "string") return refsInString(value);
  if (Array.isArray(value)) return value.flatMap(findStepRefs);
  if (value && typeof value === "object") return Object.values(value).flatMap(findStepRefs);
  return [];
}

/** 占位引用解析失败：引用的步骤还没有产出，或产出里没有该字段 */
export class StepRefError extends Error {}

/**
 * 把参数中的占位引用替换为前序步骤的实际产出：整串引用替换为原值，嵌在文字里的引用按文本插入。
 * lookup 返回 undefined 表示该步骤没有该产出（抛 StepRefError）。
 */
export function resolveStepRefs(value: unknown, lookup: (ref: StepRef) => string | null | undefined): unknown {
  const get = (ref: StepRef) => {
    const v = lookup(ref);
    if (v === undefined) throw new StepRefError(`第 ${ref.step + 1} 步没有可引用的产出「${ref.field}」`);
    return v;
  };
  if (typeof value === "string") {
    const bare = BARE_RE.exec(value);
    if (bare) return get(toRef(bare));
    return value.replace(TEMPLATE_RE(), (...m) => String(get(toRef(m as unknown as RegExpMatchArray)) ?? ""));
  }
  if (Array.isArray(value)) return value.map((v) => resolveStepRefs(v, lookup));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveStepRefs(v, lookup)]));
  return value;
}

/** 卡片展示：把占位引用换成可读的「‹第 N 步·字段›」 */
export function describeStepRefs(value: string): string {
  const bare = BARE_RE.exec(value);
  if (bare) {
    const r = toRef(bare);
    return `‹第 ${r.step + 1} 步·${r.field}›`;
  }
  return value.replace(TEMPLATE_RE(), (...m) => {
    const r = toRef(m as unknown as RegExpMatchArray);
    return `‹第 ${r.step + 1} 步·${r.field}›`;
  });
}

/** 某动作执行后可被引用的产出字段 */
export function actionOutputs(name: string): readonly string[] {
  return AI_ACTION_OUTPUTS[name as AiActionName] ?? ["title", "href"];
}

/**
 * 校验引用：只能引用排在前面的步骤，且字段必须是该步骤动作的产出；返回依赖的步骤序号（升序去重）。
 * actions[i] 为第 i 步的动作名。
 */
export function checkStepRefs(index: number, args: unknown, actions: readonly string[]): number[] {
  const deps = new Set<number>();
  for (const ref of findStepRefs(args)) {
    if (ref.step >= index) throw new StepRefError(`第 ${index + 1} 步只能引用前面步骤的产出（不能引用第 ${ref.step + 1} 步）`);
    if (ref.step < 0 || ref.step >= actions.length) throw new StepRefError(`第 ${index + 1} 步引用的第 ${ref.step + 1} 步不存在`);
    const outputs = actionOutputs(actions[ref.step]);
    if (!outputs.includes(ref.field)) {
      throw new StepRefError(`第 ${index + 1} 步引用的「${ref.field}」不是第 ${ref.step + 1} 步的产出（可引用：${outputs.join("、")}）`);
    }
    deps.add(ref.step);
  }
  return [...deps].sort((a, b) => a - b);
}
