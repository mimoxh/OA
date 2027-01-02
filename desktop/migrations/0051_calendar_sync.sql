-- 迁移 0051：日历双向同步，纯增量
-- CalendarEvent 只加列并回填；新建同步账户、映射、日志、设备密码与个人偏好五张表。不重建、不删除任何已有表和列。

-- AlterTable
ALTER TABLE "CalendarEvent" ADD COLUMN "uid" TEXT;
ALTER TABLE "CalendarEvent" ADD COLUMN "updatedAt" DATETIME;
ALTER TABLE "CalendarEvent" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'CONFIRMED';
ALTER TABLE "CalendarEvent" ADD COLUMN "syncVersion" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "CalendarEvent" ADD COLUMN "deletedAt" DATETIME;
ALTER TABLE "CalendarEvent" ADD COLUMN "deletedById" TEXT;
ALTER TABLE "CalendarEvent" ADD COLUMN "sourceAccountId" TEXT;
ALTER TABLE "CalendarEvent" ADD COLUMN "timeZone" TEXT;
ALTER TABLE "CalendarEvent" ADD COLUMN "rrule" TEXT;
ALTER TABLE "CalendarEvent" ADD COLUMN "readOnly" BOOLEAN NOT NULL DEFAULT false;

-- 回填存量：updatedAt 直接取 createdAt，沿用原有的时间格式
UPDATE "CalendarEvent" SET "uid" = "id" || '@oa-suite', "updatedAt" = "createdAt";

-- CreateTable
CREATE TABLE "CalendarAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "authKind" TEXT NOT NULL DEFAULT 'BASIC',
    "serverUrl" TEXT,
    "username" TEXT,
    "secretEncrypted" TEXT,
    "secretHint" TEXT,
    "calendarHref" TEXT,
    "calendarName" TEXT,
    "mirrorOaEvents" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'IDLE',
    "cursorJson" TEXT,
    "lastSyncAt" DATETIME,
    "nextSyncAt" DATETIME,
    "lockedUntil" DATETIME,
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CalendarAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CalendarSyncLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "accountId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "externalUid" TEXT NOT NULL,
    "externalHref" TEXT NOT NULL,
    "recurrenceId" TEXT NOT NULL DEFAULT '',
    "etag" TEXT,
    "remoteModifiedAt" DATETIME,
    "remoteIcs" TEXT,
    "syncedVersion" INTEGER NOT NULL DEFAULT 0,
    "state" TEXT NOT NULL DEFAULT 'SYNCED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME,
    "lastErrorCode" TEXT,
    "tombstoneAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CalendarSyncLink_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CalendarAccount" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CalendarSyncLink_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "CalendarEvent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CalendarSyncLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "accountId" TEXT NOT NULL,
    "eventId" TEXT,
    "kind" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "pulled" INTEGER NOT NULL DEFAULT 0,
    "pushed" INTEGER NOT NULL DEFAULT 0,
    "removed" INTEGER NOT NULL DEFAULT 0,
    "winner" TEXT,
    "fieldsJson" TEXT,
    "localModifiedAt" DATETIME,
    "remoteModifiedAt" DATETIME,
    "errorCode" TEXT,
    "durationMs" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CalendarSyncLog_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CalendarAccount" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CalendarDeviceCredential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenHint" TEXT NOT NULL,
    "lastUsedAt" DATETIME,
    "lastClient" TEXT,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CalendarDeviceCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CalendarSyncPreference" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "shareAttendees" BOOLEAN NOT NULL DEFAULT false,
    "onlyMineOrAccepted" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CalendarSyncPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "CalendarEvent_organizerId_startAt_idx" ON "CalendarEvent"("organizerId", "startAt");
CREATE INDEX "CalendarEvent_uid_idx" ON "CalendarEvent"("uid");
CREATE INDEX "CalendarEvent_deletedAt_idx" ON "CalendarEvent"("deletedAt");
CREATE INDEX "EventAttendee_userId_idx" ON "EventAttendee"("userId");
CREATE INDEX "CalendarAccount_userId_idx" ON "CalendarAccount"("userId");
CREATE INDEX "CalendarAccount_enabled_nextSyncAt_idx" ON "CalendarAccount"("enabled", "nextSyncAt");
CREATE UNIQUE INDEX "CalendarSyncLink_accountId_externalHref_recurrenceId_key" ON "CalendarSyncLink"("accountId", "externalHref", "recurrenceId");
CREATE UNIQUE INDEX "CalendarSyncLink_accountId_eventId_key" ON "CalendarSyncLink"("accountId", "eventId");
CREATE INDEX "CalendarSyncLink_eventId_idx" ON "CalendarSyncLink"("eventId");
CREATE INDEX "CalendarSyncLink_state_nextAttemptAt_idx" ON "CalendarSyncLink"("state", "nextAttemptAt");
CREATE INDEX "CalendarSyncLog_accountId_createdAt_idx" ON "CalendarSyncLog"("accountId", "createdAt");
CREATE UNIQUE INDEX "CalendarDeviceCredential_tokenHash_key" ON "CalendarDeviceCredential"("tokenHash");
CREATE INDEX "CalendarDeviceCredential_userId_idx" ON "CalendarDeviceCredential"("userId");
