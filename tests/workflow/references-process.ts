// references.test.ts 用的第二个进程：收到连接 id 先回报 started，再删除并回报结果
import { db } from "@/lib/db";
import { deleteWorkflowConnection } from "@/lib/workflow/connect/connections";

process.on("message", async (connectionId: string) => {
  process.send!("started");
  const error = await deleteWorkflowConnection(db, "manager", connectionId).then(
    () => null,
    (e: unknown) => String(e),
  );
  process.send!(error);
});
void db.workflow.count().then(() => process.send!("ready"));
