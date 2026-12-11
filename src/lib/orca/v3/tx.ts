import type { DbClient, Tx } from "@/lib/db";

type TransactionalClient = {
  $transaction<R>(fn: (tx: Tx) => Promise<R>, options?: { timeout?: number; maxWait?: number }): Promise<R>;
};

/** 在根客户端上开启事务；若调用方已经处于事务中则直接复用当前事务客户端。 */
export function withOrcaTransaction<R>(
  client: DbClient,
  fn: (tx: DbClient) => Promise<R>,
  options: { timeout?: number; maxWait?: number } = {},
): Promise<R> {
  const full = client as unknown as Partial<TransactionalClient>;
  if (typeof full.$transaction === "function") return full.$transaction((tx) => fn(tx), options);
  return fn(client);
}

/** 写锁先占：事务首条语句即写操作，SQLite 在任何读取前拿到写锁（等价 BEGIN IMMEDIATE） */
export async function acquireOrcaWriteLock(tx: DbClient): Promise<void> {
  await tx.$executeRaw`UPDATE "OrcaBridgeNode" SET "enabled" = "enabled" WHERE 0`;
}

/** 先占写锁再执行事务体：进程内由适配器互斥串行化，跨进程由 SQLite 写锁串行化（无 BUSY_SNAPSHOT 升级窗口） */
export function withOrcaWriteTransaction<R>(
  client: DbClient,
  fn: (tx: DbClient) => Promise<R>,
  options: { timeout?: number; maxWait?: number } = {},
): Promise<R> {
  return withOrcaTransaction(
    client,
    async (tx) => {
      await acquireOrcaWriteLock(tx);
      return fn(tx);
    },
    options,
  );
}
