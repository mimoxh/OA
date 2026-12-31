// publish.test.ts 用的第二个进程：收到流程 id 就送审一次，回报结果
import { db } from "@/lib/db";
import { submitWorkflowVersion } from "@/lib/workflow/server/publish";

process.on("message", async (workflowId: string) => {
  const error = await submitWorkflowVersion(db, "editor", workflowId, { baseRevision: 1 }).then(
    () => null,
    (e: unknown) => String(e),
  );
  process.send!(error);
});
void db.workflow.count().then(() => process.send!("ready"));
