-- 迁移 0022：任务附件与关联资料（TaskAttachment）——支持本地上传、关联云文档、关联聊天文件/图片及富文本内联插图（纯增量）
-- CreateTable
CREATE TABLE "TaskAttachment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'ATTACHMENT',
    "docId" TEXT,
    "imAttachmentId" TEXT,
    "imConversationId" TEXT,
    "imMessageId" TEXT,
    "storagePath" TEXT,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL DEFAULT 'application/octet-stream',
    "size" INTEGER NOT NULL DEFAULT 0,
    "width" INTEGER,
    "height" INTEGER,
    "sha256" TEXT,
    "createdById" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskAttachment_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskAttachment_imAttachmentId_fkey" FOREIGN KEY ("imAttachmentId") REFERENCES "Attachment" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "TaskAttachment_taskId_scope_sortOrder_idx" ON "TaskAttachment"("taskId", "scope", "sortOrder");

-- CreateIndex
CREATE INDEX "TaskAttachment_taskId_docId_idx" ON "TaskAttachment"("taskId", "docId");

-- CreateIndex
CREATE INDEX "TaskAttachment_imAttachmentId_idx" ON "TaskAttachment"("imAttachmentId");
