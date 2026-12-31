/** 工作流的规模与运行上限，编辑器、校验与执行器共用 */

export const MAX_NODES = 100;
export const MAX_EDGES = 200;
/** 整份定义 JSON 的 UTF-8 字节数 */
export const MAX_DEFINITION_BYTES = 512 * 1024;
/** 单个节点一次执行的输入、输出各自的上限；表达式结果与模板渲染结果同此上限 */
export const MAX_NODE_PAYLOAD_BYTES = 64 * 1024;
/** 遍历循环最多处理的项数 */
export const MAX_FOREACH_ITEMS = 100;
export const MAX_WHILE_ITERATIONS = 20;
/** 一个 HTTP 节点的状态码分支数，不含「成功」与「其他」 */
export const MAX_STATUS_BRANCHES = 20;
/** 循环套循环的层数 */
export const MAX_LOOP_DEPTH = 2;
/** 单次运行的节点执行次数，循环内每轮分别计数 */
export const MAX_NODE_EXECUTIONS = 500;
/** 单次运行的活动时间，不含等待审批等挂起时间 */
export const MAX_ACTIVE_MS = 30 * 60_000;
export const MAX_AI_CALLS = 30;
/** AI 节点每次调用模型的时限（秒）：没设置时的值，以及能设置的最大值 */
export const DEFAULT_AI_TIMEOUT_SEC = 180;
export const MAX_AI_TIMEOUT_SEC = MAX_ACTIVE_MS / 1000;
/** 人工审批最长等 30 天；不设则一直等 */
export const MAX_APPROVAL_TIMEOUT_HOURS = 30 * 24;

export const MAX_EXPRESSION_LENGTH = 2000;
/** 括号、一元运算、三元、函数参数与下标的嵌套层数 */
export const MAX_EXPRESSION_DEPTH = 32;
/** 单次求值的步数：每个运算、处理的每一项、每 1 KB 文本各计一步 */
export const MAX_EXPRESSION_STEPS = 100_000;
/** 表达式能处理或产生的列表的项数 */
export const MAX_EXPRESSION_ITEMS = 10_000;

/** 定义 JSON 的嵌套层数，先于其他解析检查，防止深层嵌套撑爆调用栈 */
export const MAX_DEFINITION_DEPTH = 64;
/** 一次校验最多返回的错误条数 */
export const MAX_ISSUES = 200;

/** 节点输入输出正文保留的天数，到期后清空，执行记录保留 */
export const NODE_PAYLOAD_RETENTION_DAYS = 30;
/** 运行元数据（状态、耗时、错误类别）至少保留的天数。目前到期只统计、不删除 */
export const RUN_METADATA_RETENTION_DAYS = 180;

/** 所有执行器合计同时执行的运行数，等待中的运行不计 */
export const MAX_CONCURRENT_RUNS = 3;
export const MAX_RUNS_PER_WORKFLOW = 1;
/** 单次运行内同时执行的节点数 */
export const MAX_PARALLEL_NODES = 4;
/** 只读节点因执行器中断而重做的上限，含第一次 */
export const MAX_NODE_ATTEMPTS = 3;
