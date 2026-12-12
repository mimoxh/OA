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

/** 串行写事务：进入事务后先取写锁（等价于 BEGIN IMMEDIATE），之后的授权复查与写入对并发写者原子。已处于事务中时复用当前事务。 */
export function runSqliteImmediateTx<R>(
  client: DbClient,
  fn: (tx: DbClient) => Promise<R>,
  options: { timeout?: number; maxWait?: number } = {},
): Promise<R> {
  return withOrcaTransaction(client, async (tx) => {
    await tx.$executeRaw`UPDATE "OrcaCommand" SET "id" = "id" WHERE 1 = 0`;
    return fn(tx);
  }, options);
}
