import "dotenv/config";
import { db } from "@/lib/db";
import { parkIndependentTasks } from "@/lib/pms/park-independent-tasks";

/**
 * 回滚脚本：把独立任务（Task.projectId 为空）挂回各创建人的「个人待办」项目（TODO-<用户 id>）。
 * 回滚到不支持独立任务的旧版本应用之前运行；数据库结构不需要回滚。可重复执行，全部任务在一个事务里处理。
 * 用法：pnpm exec tsx scripts/pms/park-independent-tasks.ts [--dry-run]
 */
async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const result = dryRun
    ? await parkIndependentTasks(db, { dryRun: true })
    : await db.$transaction((tx) => parkIndependentTasks(tx), { maxWait: 60_000, timeout: 30 * 60_000 });
  const verb = dryRun ? "将挂回" : "已挂回";
  console.log(`[park-independent-tasks] ${dryRun ? "演练（未写库）" : "完成"}：${verb} ${result.parked} 个独立任务，新建 ${result.projectsCreated} 个「个人待办」项目。`);
  if (result.clearedRefs) console.log(`[park-independent-tasks] ${result.clearedRefs} 个不属于目标项目的任务类型 / 里程碑${dryRun ? "将被" : "已"}清空。`);
  if (result.narrowedTaskIds.length) {
    console.log(`[park-independent-tasks] ${result.narrowedTaskIds.length} 个任务挂回后只有创建人可见（原负责人、协作人或来源会话成员在旧版本里看不到）：`);
    console.log(result.narrowedTaskIds.join("\n"));
  }
}

main()
  .catch((err) => {
    console.error("[park-independent-tasks] 执行失败：", err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
