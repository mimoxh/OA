// pg 不带类型。这里只声明 workflow-sql.ts 用到的部分
declare module "pg" {
  type Result = { fields: { name: string }[]; rows: Record<string, unknown>[]; rowCount: number | null };
  interface Client {
    on(event: "error", listener: (e: Error) => void): this;
    connect(): Promise<void>;
    query(query: string | { text: string; values?: unknown[]; queryMode?: "extended" }): Promise<Result>;
    end(): Promise<void>;
  }
  const pg: { Client: new (config: Record<string, unknown>) => Client; types: { setTypeParser(oid: number, parse: (v: string) => unknown): void } };
  export default pg;
}
