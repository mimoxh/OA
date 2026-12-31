/** SQL 节点的上限与默认值，执行与界面共用 */
export const SQL_ROWS = { min: 1, max: 1_000, default: 200 } as const;
export const SQL_TIMEOUT_MS = { min: 100, max: 30_000, default: 5_000 } as const;
export const MAX_STATEMENT_LENGTH = 20_000;
