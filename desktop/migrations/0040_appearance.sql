-- 全员默认与个人工作区背景，未设置时不保存记录
CREATE TABLE "Appearance" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "preset" TEXT,
    "image" TEXT,
    "mime" TEXT
);
