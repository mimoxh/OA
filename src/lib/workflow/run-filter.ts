/** 运行记录的筛选：地址栏参数与查询条件的换算，页面与「加载更多」共用 */
import { WORKFLOW_RUN_STATUS, WORKFLOW_RUN_TRIGGER } from "./definitions-shared";

/** 重跑的触发方式存的是 MANUAL 或 STEP，显示与筛选时单独算一类 */
export const RERUN_FILTER = "RERUN";
export const RUN_TRIGGER_FILTERS: readonly { value: string; label: string }[] = [...Object.entries(WORKFLOW_RUN_TRIGGER).map(([value, label]) => ({ value, label })), { value: RERUN_FILTER, label: "重跑" }];

export type RunFilter = {
  status?: string;
  trigger?: string;
  startedBy?: string;
  /** 创建时间，含 from，不含 before */
  from?: Date;
  before?: Date;
};

export const RUN_FILTER_PARAMS = ["status", "trigger", "by", "from", "to"] as const;
/** 地址栏里的写法；from、to 是 yyyy-MM-dd，to 含当天 */
export type RunFilterParams = Partial<Record<(typeof RUN_FILTER_PARAMS)[number], string>>;

/** 当地时间那一天的零点；不是有效日期时为 null */
function dayStart(text: string | undefined, plusDays = 0): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? "");
  if (!m) return null;
  const [year, month, day] = m.slice(1).map(Number);
  if (new Date(year, month - 1, day).getDate() !== day || month < 1 || month > 12) return null;
  return new Date(year, month - 1, day + plusDays);
}

/** 不认识的值忽略 */
export function parseRunFilter({ status, trigger, by, from, to }: RunFilterParams): RunFilter {
  const start = dayStart(from);
  const end = dayStart(to, 1);
  return {
    ...(status && Object.hasOwn(WORKFLOW_RUN_STATUS, status) ? { status } : {}),
    ...(trigger && RUN_TRIGGER_FILTERS.some((t) => t.value === trigger) ? { trigger } : {}),
    ...(by ? { startedBy: by } : {}),
    ...(start ? { from: start } : {}),
    ...(end ? { before: end } : {}),
  };
}
