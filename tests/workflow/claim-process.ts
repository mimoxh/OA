// runner.test.ts 用的第二个执行器进程：收到时间就抢占一次，回报抢到的运行
import { db } from "@/lib/db";
import { claimWorkflowRuns } from "@/lib/workflow/server/runner";

process.on("message", async (now: string) => {
  process.send!((await claimWorkflowRuns(db, new Date(now))).map((c) => c.runId));
});
void db.workflow.count().then(() => process.send!("ready"));
