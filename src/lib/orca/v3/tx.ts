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
