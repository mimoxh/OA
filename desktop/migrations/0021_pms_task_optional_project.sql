-- 0021：Task.projectId 改为可空，支持不属于任何项目的独立任务（projectId 为 NULL）。
-- SQLite 不能直接去掉列的 NOT NULL，所以按标准流程重建 Task 表：建 new_Task、整表原样复制、删除旧表、改名、重建索引。
-- 除 projectId 去掉 NOT NULL 外，全部列（含 0020 新增的 ext / sourceConversationId / sourceMessageId / sourceVisible）、默认值、6 个外键与 5 个索引都与重建前一致；不改写任何数据，存量任务的 projectId 保持原值。
-- 必须在 foreign_keys = OFF 下执行（应用内迁移在事务开始前已关闭，手工执行时由下面的 PRAGMA 关闭），否则 DROP TABLE 会级联删除子任务、工时与协作人；应用内迁移结束前会执行 foreign_key_check。
-- 回滚旧版本应用前，先运行 scripts/pms/park-independent-tasks.ts 把独立任务挂回各创建人的「个人待办」项目；数据库结构无需回滚。
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Task" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "no" INTEGER NOT NULL,
    "projectId" TEXT,
    "typeId" TEXT,
    "milestoneId" TEXT,
    "parentId" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'TODO',
    "priority" TEXT NOT NULL DEFAULT 'MEDIUM',
    "assigneeId" TEXT,
    "reporterId" TEXT NOT NULL,
    "startDate" DATETIME,
    "dueDate" DATETIME,
    "estimateHours" REAL,
    "sortOrder" REAL NOT NULL DEFAULT 0,
    "completedAt" DATETIME,
    "ext" TEXT NOT NULL DEFAULT '{}',
    "sourceConversationId" TEXT,
    "sourceMessageId" TEXT,
    "sourceVisible" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Task_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Task_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "TaskType" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Task_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Task" ("assigneeId", "completedAt", "createdAt", "description", "dueDate", "estimateHours", "ext", "id", "milestoneId", "no", "parentId", "priority", "projectId", "reporterId", "sortOrder", "sourceConversationId", "sourceMessageId", "sourceVisible", "startDate", "status", "title", "typeId", "updatedAt") SELECT "assigneeId", "completedAt", "createdAt", "description", "dueDate", "estimateHours", "ext", "id", "milestoneId", "no", "parentId", "priority", "projectId", "reporterId", "sortOrder", "sourceConversationId", "sourceMessageId", "sourceVisible", "startDate", "status", "title", "typeId", "updatedAt" FROM "Task";
DROP TABLE "Task";
ALTER TABLE "new_Task" RENAME TO "Task";
CREATE INDEX "Task_assigneeId_status_idx" ON "Task"("assigneeId", "status");
CREATE INDEX "Task_reporterId_idx" ON "Task"("reporterId");
CREATE INDEX "Task_dueDate_idx" ON "Task"("dueDate");
CREATE INDEX "Task_sourceConversationId_idx" ON "Task"("sourceConversationId");
CREATE UNIQUE INDEX "Task_projectId_no_key" ON "Task"("projectId", "no");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
