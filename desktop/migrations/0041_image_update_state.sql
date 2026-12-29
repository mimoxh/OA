-- 镜像更新检查的结果、通知去重与一键更新进度
CREATE TABLE "ImageUpdateState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source" TEXT,
    "latestRevision" TEXT,
    "latestVersion" TEXT,
    "latestCreated" TEXT,
    "latestDigest" TEXT,
    "baselineDigest" TEXT,
    "baselineRunning" TEXT,
    "checkedAt" DATETIME,
    "checkError" TEXT,
    "checkNote" TEXT,
    "notifiedTarget" TEXT,
    "updatingSince" DATETIME,
    "updatingFrom" TEXT
);
