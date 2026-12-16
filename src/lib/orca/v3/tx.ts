import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DbClient, Tx } from "@/lib/db";

declare const orcaWriteTxBrand: unique symbol;
export type OrcaWriteTx = DbClient & { readonly [orcaWriteTxBrand]: true };

type TransactionalClient = {
  $transaction<R>(fn: (tx: Tx) => Promise<R>, options?: { timeout?: number; maxWait?: number }): Promise<R>;
};

type OrcaTxScope = { active: boolean };
const orcaTxStorage = new AsyncLocalStorage<OrcaTxScope>();

/** 当前异步上下文是否仍处于 withOrcaTransaction 打开的写事务内。 */
export function isInsideOrcaTransaction(): boolean {
  return orcaTxStorage.getStore()?.active === true;
}

/** 在根客户端上开启事务；若调用方已经处于事务中则直接复用当前事务客户端。 */
export function withOrcaTransaction<R>(
  client: DbClient,
  fn: (tx: DbClient) => Promise<R>,
  options: { timeout?: number; maxWait?: number } = {},
): Promise<R> {
  const full = client as unknown as Partial<TransactionalClient>;
  if (typeof full.$transaction === "function") {
    return full.$transaction((tx) => {
      const scope: OrcaTxScope = { active: true };
      return orcaTxStorage.run(scope, async () => {
        try {
          return await fn(tx);
        } finally {
          scope.active = false;
        }
      });
    }, options);
  }
  return fn(client);
}

/** 写锁先占：事务首条语句即写操作，SQLite 在任何读取前拿到写锁（等价 BEGIN IMMEDIATE） */
export async function acquireOrcaWriteLock(tx: DbClient): Promise<void> {
  await tx.$executeRaw`UPDATE "OrcaBridgeNode" SET "enabled" = "enabled" WHERE 0`;
}

/** 串行写事务：进入事务后先取写锁（等价于 BEGIN IMMEDIATE），之后的授权复查与写入对并发写者原子。已处于事务中时复用当前事务。 */
export function runSqliteImmediateTx<R>(
  client: DbClient,
  fn: (tx: OrcaWriteTx) => Promise<R>,
  options: { timeout?: number; maxWait?: number } = {},
): Promise<R> {
  return withOrcaTransaction(
    client,
    async (tx) => {
      await acquireOrcaWriteLock(tx);
      return fn(tx as OrcaWriteTx);
    },
    options,
  );
}

type OrcaRunWriteMethod = "create" | "createMany" | "update" | "updateMany" | "upsert" | "delete" | "deleteMany";

/**
 * TaskOrcaRun 的唯一写入口：只收写锁内的客户端，读状态 → 写 run 才不会夹进别人的派单 / 取消 / 回执。
 * 直接写 `client.taskOrcaRun.update(...)` 由 oa/orca-run-writes 拦下。
 */
export function orcaRunWrites(tx: OrcaWriteTx): Pick<OrcaWriteTx["taskOrcaRun"], OrcaRunWriteMethod> {
  return tx.taskOrcaRun;
}

/** 先占写锁再执行事务体：进程内由适配器互斥串行化，跨进程由 SQLite 写锁串行化（无 BUSY_SNAPSHOT 升级窗口） */
export const withOrcaWriteTransaction = runSqliteImmediateTx;
