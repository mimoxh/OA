// 本测试不走 prisma：直接用 better-sqlite3 建旧库再跑迁移
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const i20 = files.findIndex((f) => /^0020_/.test(f));
const i21 = files.findIndex((f) => /^0021_/.test(f));
const sqlOf = (i: number) => fs.readFileSync(path.join(MIGRATIONS_DIR, files[i]), "utf8");
const statements = (i: number) =>
  sqlOf(i)
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

/** 复制前 upTo 个迁移文件到独立目录，模拟只升级到某个版本 */
function stage(dir: string, name: string, upTo: number) {
  const out = path.join(dir, name);
  fs.mkdirSync(out);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(out, f));
  return out;
}

type Row = Record<string, unknown>;
type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
type FkInfo = { table: string; from: string; to: string; on_update: string; on_delete: string };

const NEW_TASK_COLUMNS = { ext: "{}", sourceConversationId: null, sourceMessageId: null, sourceVisible: 1 };
const TASK_INDEXES = ["Task_assigneeId_status_idx", "Task_dueDate_idx", "Task_projectId_no_key", "Task_reporterId_idx", "Task_sourceConversationId_idx"];
const COUNTED_TABLES = ["Role", "User", "Project", "ProjectMember", "Milestone", "TaskType", "Task", "TimeLog", "Comment"];

const taskRows = (db: Database.Database) => db.prepare(`SELECT * FROM "Task" ORDER BY id`).all() as Row[];
const columns = (db: Database.Database, table: string) =>
  new Map((db.prepare(`PRAGMA table_info("${table}")`).all() as ColumnInfo[]).map((c) => [c.name, { type: c.type, notnull: c.notnull, dflt_value: c.dflt_value, pk: c.pk }]));
const foreignKeys = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as FkInfo[])
    .map((f) => `${f.from} -> ${f.table}.${f.to} update:${f.on_update} delete:${f.on_delete}`)
    .sort();
const indexes = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA index_list("${table}")`).all() as { name: string; unique: number; origin: string }[]).filter((i) => i.origin === "c");
const indexNames = (db: Database.Database, table: string) => indexes(db, table).map((i) => i.name).sort();
const counts = (db: Database.Database) =>
  Object.fromEntries(COUNTED_TABLES.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n]));
const count = (db: Database.Database, table: string, where = "1 = 1") => (db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`).get() as { n: number }).n;

/** 在 0019 结构的库里写入真实的项目、里程碑、任务类型、父子任务、工时与评论 */
function seedOldData(dbFile: string) {
  const db = new Database(dbFile);
  const now = "2026-01-05T08:00:00.000Z";
  try {
    db.pragma("foreign_keys = ON");
    db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["pms:view"]', 2, 0)`).run();
    for (const u of ["u1", "u2"]) db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES (?, ?, ?, 'h', 'r1', ?)`).run(u, `${u}@x.test`, `用户 ${u}`, now);
    for (const p of ["p1", "p2"]) {
      db.prepare(`INSERT INTO "Project" (id, code, name, ownerId, updatedAt) VALUES (?, ?, ?, 'u1', ?)`).run(p, `PRJ-${p}`, `项目 ${p}`, now);
      db.prepare(`INSERT INTO "ProjectMember" (id, projectId, userId, role) VALUES (?, ?, 'u1', 'owner')`).run(`pm-${p}`, p);
      db.prepare(`INSERT INTO "Milestone" (id, projectId, name) VALUES (?, ?, '一期交付')`).run(`ms-${p}`, p);
      db.prepare(`INSERT INTO "TaskType" (id, projectId, name) VALUES (?, ?, '需求')`).run(`tt-${p}`, p);
    }
    const insert = db.prepare(
      `INSERT INTO "Task" (id, no, projectId, typeId, milestoneId, parentId, title, description, status, priority, assigneeId, reporterId, startDate, dueDate, estimateHours, sortOrder, completedAt, createdAt, updatedAt)
       VALUES (@id, @no, @projectId, @typeId, @milestoneId, @parentId, @title, @description, @status, @priority, @assigneeId, @reporterId, @startDate, @dueDate, @estimateHours, @sortOrder, @completedAt, @createdAt, @updatedAt)`,
    );
    const blank = { typeId: null, milestoneId: null, parentId: null, description: null, status: "TODO", priority: "MEDIUM", assigneeId: null, reporterId: "u1", startDate: null, dueDate: null, estimateHours: null, sortOrder: 0, completedAt: null, createdAt: now, updatedAt: now };
    insert.run({
      id: "t-full",
      no: 1,
      projectId: "p1",
      typeId: "tt-p1",
      milestoneId: "ms-p1",
      parentId: null,
      title: "带全部字段的父任务",
      description: "含引号 ' \" 与换行\n第二行",
      status: "DONE",
      priority: "URGENT",
      assigneeId: "u2",
      reporterId: "u1",
      startDate: "2026-01-01T00:00:00.000Z",
      dueDate: 1767916800000,
      estimateHours: 3.5,
      sortOrder: 1000.25,
      completedAt: "2026-01-04T10:30:00.000Z",
      createdAt: "2025-12-31T23:59:59.999Z",
      updatedAt: now,
    });
    insert.run({ ...blank, id: "t-child", no: 2, projectId: "p1", parentId: "t-full", title: "子任务", assigneeId: "u1", reporterId: "u2", status: "IN_PROGRESS" });
    insert.run({ ...blank, id: "t-bare", no: 3, projectId: "p1", title: "只有必填字段的任务" });
    for (let n = 1; n <= 60; n++) {
      insert.run({ ...blank, id: `t-bulk-${String(n).padStart(2, "0")}`, no: n, projectId: "p2", typeId: n % 2 ? "tt-p2" : null, milestoneId: n % 3 ? null : "ms-p2", title: `批量任务 ${n}`, sortOrder: n * 1000, status: n % 4 ? "TODO" : "REVIEW" });
    }
    db.prepare(`INSERT INTO "TimeLog" (id, taskId, userId, hours, note) VALUES ('tl1', 't-full', 'u2', 2.5, '联调'), ('tl2', 't-child', 'u1', 1, NULL), ('tl3', 't-bulk-01', 'u1', 4, NULL)`).run();
    db.prepare(`INSERT INTO "Comment" (id, targetType, targetId, authorId, content, updatedAt) VALUES ('c1', 'task', 't-full', 'u2', '已完成', ?)`).run(now);
  } finally {
    db.close();
  }
}

describe("迁移 0020 / 0021：多维表格引擎 v2 与 Task.projectId 可空", () => {
  it("迁移文件 0001..0021 连续编号、UTF-8 有效、文件头有中文说明且注释独立成行", () => {
    assert.equal(files[i20], "0020_base_engine_v2.sql");
    assert.equal(files[i21], "0021_pms_task_optional_project.sql");
    assert.equal(i21, i20 + 1);
    assert.match(files[i20 - 1], /^0019_/);
    assert.deepEqual(files.slice(0, 21).map((f) => f.slice(0, 4)), Array.from({ length: 21 }, (_, i) => String(i + 1).padStart(4, "0")));
    for (const i of [i20, i21]) {
      new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[i])));
      assert.match(sqlOf(i).split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
      for (const line of sqlOf(i).split(/\r?\n/)) if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
    }
    assert.match(sqlOf(i21), /scripts\/pms\/park-independent-tasks\.ts/, "0021 文件头写明回滚脚本");
  });

  it("0020 纯增量：只有 Task 的 4 个 ADD COLUMN、6 张新表与 CREATE INDEX，不重建、不改写旧数据", () => {
    const st = statements(i20);
    assert.deepEqual(
      st.filter((s) => s.startsWith("ALTER TABLE")).map((s) => /^ALTER TABLE "(\w+)" ADD COLUMN "(\w+)"/.exec(s)?.slice(1, 3).join(".")),
      ["Task.ext", "Task.sourceConversationId", "Task.sourceMessageId", "Task.sourceVisible"],
    );
    assert.deepEqual(
      st.filter((s) => s.startsWith("CREATE TABLE")).map((s) => /^CREATE TABLE "(\w+)"/.exec(s)?.[1]),
      ["TaskCollaborator", "BaseApp", "BaseTable", "BaseView", "BaseDeliverableVersion", "BaseDeliverableEmbedding"],
    );
    for (const s of st) assert.match(s, /^(ALTER TABLE "Task" ADD COLUMN|CREATE TABLE "(TaskCollaborator|Base\w+)"|CREATE (UNIQUE )?INDEX ")/, `只允许增量语句：${s.slice(0, 60)}`);
    assert.doesNotMatch(sqlOf(i20), /^\s*(DROP|DELETE|UPDATE|INSERT|RENAME|PRAGMA)\b/im);
    assert.doesNotMatch(sqlOf(i20), /RedefineTables|"new_/);
    assert.match(sqlOf(i20), /ALTER TABLE "Task" ADD COLUMN "ext" TEXT NOT NULL DEFAULT '\{\}'/);
    assert.match(sqlOf(i20), /ALTER TABLE "Task" ADD COLUMN "sourceVisible" BOOLEAN NOT NULL DEFAULT true/);
    assert.doesNotMatch(sqlOf(i20), /"projectId"/, "projectId 的可空化留给 0021");
  });

  it("0021 只重建 Task 表：整表原样复制全部 23 列，除 projectId 去掉 NOT NULL 外不改结构、不改写数据", () => {
    const st = statements(i21);
    const kinds = st.map((s) => s.replace(/\s+/g, " ").replace(/^(CREATE TABLE "\w+"|INSERT INTO "\w+"|CREATE (?:UNIQUE )?INDEX "\w+").*$/, "$1"));
    assert.deepEqual(kinds, [
      "PRAGMA defer_foreign_keys=ON",
      "PRAGMA foreign_keys=OFF",
      'CREATE TABLE "new_Task"',
      'INSERT INTO "new_Task"',
      'DROP TABLE "Task"',
      'ALTER TABLE "new_Task" RENAME TO "Task"',
      'CREATE INDEX "Task_assigneeId_status_idx"',
      'CREATE INDEX "Task_reporterId_idx"',
      'CREATE INDEX "Task_dueDate_idx"',
      'CREATE INDEX "Task_sourceConversationId_idx"',
      'CREATE UNIQUE INDEX "Task_projectId_no_key"',
      "PRAGMA foreign_keys=ON",
      "PRAGMA defer_foreign_keys=OFF",
    ]);
    assert.doesNotMatch(sqlOf(i21), /^\s*(DELETE|UPDATE)\b/im);
    const create = st.find((s) => s.startsWith('CREATE TABLE "new_Task"')) ?? "";
    const created = [...create.matchAll(/^\s+"(\w+)" /gm)].map((m) => m[1]);
    assert.equal(created.length, 23);
    assert.match(create, /^\s+"projectId" TEXT,$/m);
    const copy = /^INSERT INTO "new_Task" \(([^)]+)\) SELECT (.+) FROM "Task"$/.exec(st.find((s) => s.startsWith("INSERT INTO")) ?? "");
    assert.ok(copy, "INSERT … SELECT … FROM Task，没有 WHERE");
    const names = (list: string) => list.split(",").map((c) => c.trim().replace(/"/g, ""));
    assert.deepEqual(names(copy[1]), names(copy[2]), "按同名列一一复制，没有表达式");
    assert.deepEqual([...names(copy[1])].sort(), [...created].sort(), "复制了新表的每一列");
  });

  it("已有数据卷从 0019 升级：0020 之后旧行只多出默认值列，0021 重建后行数、每一列的值、外键与索引都不变", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig2021-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      const backups = path.join(dir, "backups");
      migrate(dbFile, stage(dir, "v19", i20), backups);
      seedOldData(dbFile);

      let db = new Database(dbFile, { readonly: true });
      const rows19 = taskRows(db);
      const counts19 = counts(db);
      const fks19 = foreignKeys(db, "Task");
      const cols19 = columns(db, "Task");
      db.close();
      assert.equal(rows19.length, 63);
      assert.equal(cols19.get("projectId")?.notnull, 1);
      assert.equal(fks19.length, 6);

      assert.deepEqual(migrate(dbFile, stage(dir, "v20", i21), backups), [files[i20]]);
      db = new Database(dbFile, { readonly: true });
      const rows20 = taskRows(db);
      const cols20 = columns(db, "Task");
      try {
        assert.deepEqual(rows20, rows19.map((r) => ({ ...r, ...NEW_TASK_COLUMNS })), "旧列的值不变，新列取默认值");
        assert.deepEqual(counts(db), counts19);
        assert.deepEqual(foreignKeys(db, "Task"), fks19);
        assert.equal(cols20.get("projectId")?.notnull, 1, "0020 不动 projectId");
        assert.deepEqual([...cols20.keys()].slice(0, cols19.size), [...cols19.keys()], "旧列的顺序不变，新列追加在最后");
        for (const [name, info] of cols19) assert.deepEqual(cols20.get(name), info, name);
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }

      const v21Dir = stage(dir, "v21", i21 + 1);
      assert.deepEqual(migrate(dbFile, v21Dir, backups), [files[i21]]);
      assert.deepEqual(migrate(dbFile, v21Dir, backups), [], "再次执行不做任何事");
      assert.equal(fs.readdirSync(backups).length, 2, "每次升级前各备份一份");
      db = new Database(dbFile, { readonly: true });
      try {
        assert.deepEqual(taskRows(db), rows20, "重建前后每一行、每一列的值完全相同");
        assert.deepEqual(counts(db), counts19, "任务、工时、评论等行数不变");
        assert.deepEqual(foreignKeys(db, "Task"), fks19, "6 个外键及其级联规则不变");
        const cols21 = columns(db, "Task");
        assert.equal(cols21.size, 23);
        for (const [name, info] of cols20) assert.deepEqual(cols21.get(name), name === "projectId" ? { ...info, notnull: 0 } : info, name);
        assert.deepEqual(indexNames(db, "Task"), TASK_INDEXES);
        assert.equal(indexes(db, "Task").find((i) => i.name === "Task_projectId_no_key")?.unique, 1);
        assert.deepEqual(db.pragma("foreign_key_check"), [], "外键完整");
        assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
        assert.equal(count(db, "sqlite_master", `name LIKE 'new_%'`), 0, "没有残留的临时表");
        for (const table of ["TimeLog", "TaskCollaborator"]) assert.ok(foreignKeys(db, table).some((f) => f.startsWith("taskId -> Task.id")), `${table} 仍指向 Task`);
        assert.deepEqual(indexNames(db, "TaskCollaborator"), ["TaskCollaborator_taskId_userId_key", "TaskCollaborator_userId_idx"]);
        assert.deepEqual(indexNames(db, "BaseApp"), ["BaseApp_key_key"]);
        assert.deepEqual(indexNames(db, "BaseTable"), ["BaseTable_appId_key_key"]);
        assert.deepEqual(indexNames(db, "BaseView"), ["BaseView_tableKind_tableRef_scope_ownerId_idx"]);
        assert.deepEqual(indexNames(db, "BaseDeliverableVersion"), [
          "BaseDeliverableVersion_isLatest_deletedAt_createdAt_idx",
          "BaseDeliverableVersion_tableKind_tableRef_rowId_fieldId_isLatest_idx",
          "BaseDeliverableVersion_tableKind_tableRef_rowId_fieldId_version_key",
        ]);
        assert.deepEqual(indexNames(db, "BaseDeliverableEmbedding"), ["BaseDeliverableEmbedding_modelKey_versionId_idx", "BaseDeliverableEmbedding_versionId_modelKey_chunkIndex_key"]);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("升级后可以写入独立任务、协作人、应用登记与交付物版本；唯一约束与级联删除生效", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig2021b-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, stage(dir, "v19", i20), path.join(dir, "backups"));
      seedOldData(dbFile);
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(i20));
      const db = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        db.pragma("foreign_keys = ON");
        const addTask = db.prepare(`INSERT INTO "Task" (id, no, projectId, title, reporterId, updatedAt) VALUES (?, ?, ?, ?, 'u1', ?)`);
        addTask.run("solo-1", 1, null, "独立任务 1", now);
        addTask.run("solo-2", 1, null, "独立任务 2", now);
        assert.deepEqual(db.prepare(`SELECT projectId, ext, sourceConversationId, sourceMessageId, sourceVisible, status FROM "Task" WHERE id = 'solo-1'`).get(), {
          projectId: null,
          ...NEW_TASK_COLUMNS,
          status: "TODO",
        });
        assert.throws(() => addTask.run("dup", 1, "p1", "项目内编号重复", now), /UNIQUE/, "项目内 (projectId, no) 仍然唯一");
        assert.throws(() => addTask.run("ghost", 9, "no-such-project", "项目不存在", now), /FOREIGN KEY/);
        db.prepare(`UPDATE "Task" SET sourceConversationId = 'conv-1', sourceMessageId = 'msg-1', sourceVisible = 0, ext = '{"f1":"x"}' WHERE id = 'solo-2'`).run();

        const addCollaborator = db.prepare(`INSERT INTO "TaskCollaborator" (id, taskId, userId) VALUES (?, ?, ?)`);
        addCollaborator.run("tc1", "solo-1", "u2");
        addCollaborator.run("tc2", "t-full", "u2");
        assert.throws(() => addCollaborator.run("tc3", "solo-1", "u2"), /UNIQUE/);
        assert.throws(() => addCollaborator.run("tc4", "no-such-task", "u2"), /FOREIGN KEY/);

        db.prepare(`INSERT INTO "BaseApp" (id, key, name, kind, moduleKey, updatedAt) VALUES ('app1', 'pms', '项目管理', 'builtin', 'pms', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT icon, color, templateVersion, config, enabled FROM "BaseApp" WHERE id = 'app1'`).get(), { icon: "🧩", color: "#2383e2", templateVersion: 1, config: "{}", enabled: 1 });
        assert.throws(() => db.prepare(`INSERT INTO "BaseApp" (id, key, name, updatedAt) VALUES ('app2', 'pms', '重复', ?)`).run(now), /UNIQUE/);
        db.prepare(`INSERT INTO "BaseTable" (id, appId, key, name, entityKey, updatedAt) VALUES ('tb1', 'app1', 'task', '任务', 'pms.task', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT source, fields, rowAcl, revision, sortOrder FROM "BaseTable" WHERE id = 'tb1'`).get(), { source: "entity", fields: "[]", rowAcl: "{}", revision: 1, sortOrder: 0 });
        assert.throws(() => db.prepare(`INSERT INTO "BaseTable" (id, appId, key, name, updatedAt) VALUES ('tb2', 'app1', 'task', '重复', ?)`).run(now), /UNIQUE/);
        db.prepare(`INSERT INTO "BaseView" (id, tableRef, name, updatedAt) VALUES ('v1', 'pms.task', '我的视图', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT tableKind, type, scope, ownerId, config FROM "BaseView" WHERE id = 'v1'`).get(), { tableKind: "base", type: "table", scope: "personal", ownerId: null, config: "{}" });

        const addVersion = db.prepare(
          `INSERT INTO "BaseDeliverableVersion" (id, tableKind, tableRef, rowId, fieldId, version, fileName, ext, family, mediaType, size, sha256, createdById) VALUES (?, 'base', 'pms.task', 'solo-1', 'f1', ?, '方案.pdf', 'pdf', 'pdf', 'application/pdf', 1024, 'abc', 'u1')`,
        );
        addVersion.run("dv1", 1);
        addVersion.run("dv2", 2);
        assert.throws(() => addVersion.run("dv3", 2), /UNIQUE/, "同一行同一字段的版本号唯一");
        assert.deepEqual(db.prepare(`SELECT text, textStatus, isLatest, deletedAt, note FROM "BaseDeliverableVersion" WHERE id = 'dv1'`).get(), { text: "", textStatus: "empty", isLatest: 1, deletedAt: null, note: null });
        const addEmbedding = db.prepare(`INSERT INTO "BaseDeliverableEmbedding" (id, versionId, modelKey, dimensions, chunkIndex, contentHash, content, vector) VALUES (?, ?, 'm1', 2, ?, 'h', '正文', ?)`);
        addEmbedding.run("e1", "dv1", 0, Buffer.from([1, 2]));
        addEmbedding.run("e2", "dv2", 0, Buffer.from([3, 4]));
        assert.throws(() => addEmbedding.run("e3", "dv1", 0, Buffer.from([5])), /UNIQUE/);
        db.prepare(`DELETE FROM "BaseDeliverableVersion" WHERE id = 'dv1'`).run();
        assert.deepEqual(db.prepare(`SELECT id FROM "BaseDeliverableEmbedding"`).pluck().all(), ["e2"], "交付物版本删除时向量级联删除");
        db.prepare(`DELETE FROM "BaseApp" WHERE id = 'app1'`).run();
        assert.equal(count(db, "BaseTable"), 0, "应用删除时表登记级联删除");

        db.prepare(`DELETE FROM "Task" WHERE id = 't-full'`).run();
        assert.equal(count(db, "Task", `id = 't-child'`), 0, "父任务删除时子任务级联删除");
        assert.deepEqual(db.prepare(`SELECT id FROM "TimeLog"`).pluck().all(), ["tl3"], "任务删除时工时级联删除");
        assert.deepEqual(db.prepare(`SELECT id FROM "TaskCollaborator"`).pluck().all(), ["tc1"], "任务删除时协作人级联删除");
        db.prepare(`DELETE FROM "Project" WHERE id = 'p2'`).run();
        assert.equal(count(db, "Task", `projectId = 'p2'`), 0, "项目删除时项目内任务级联删除");
        assert.deepEqual(db.prepare(`SELECT id FROM "Task" WHERE projectId IS NULL ORDER BY id`).pluck().all(), ["solo-1", "solo-2"], "独立任务不受项目删除影响");
        db.prepare(`DELETE FROM "Task" WHERE id = 'solo-1'`).run();
        assert.equal(count(db, "TaskCollaborator"), 0);
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("由 prisma db push 建出的 0019 结构旧库（没有迁移登记）会补登到 0019，再执行 0020 与 0021", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig2021c-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, stage(dir, "v19", i20), path.join(dir, "backups"));
      seedOldData(dbFile);
      const raw = new Database(dbFile);
      raw.exec(`DROP TABLE "_oa_migrations"`);
      raw.close();
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(i20));
      const db = new Database(dbFile, { readonly: true });
      try {
        assert.equal(count(db, "Task"), 63);
        assert.equal(columns(db, "Task").get("projectId")?.notnull, 0);
        assert.equal(count(db, "_oa_migrations"), files.length);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("全新安装与再次执行幂等；全量迁移得到的库与 prisma/schema.prisma 完全一致", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig2021d-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files);
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
      const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
        encoding: "utf8",
      });
      const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()));
      assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";'], "只差迁移登记表");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migration --check 退出码为 0，桌面快照包含 Base 各表、任务协作人与可空的 Task.projectId", () => {
    const out = execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { cwd: process.cwd(), encoding: "utf8" });
    assert.match(out, /已是最新/);
    const snap = fs.readFileSync(path.join(MIGRATIONS_DIR, "schema.prisma"), "utf8");
    for (const model of ["TaskCollaborator", "BaseApp", "BaseTable", "BaseView", "BaseDeliverableVersion", "BaseDeliverableEmbedding"]) assert.match(snap, new RegExp(`model ${model} \\{`));
    const task = /model Task \{[\s\S]*?\n\}/.exec(snap)?.[0] ?? "";
    assert.match(task, /projectId\s+String\?/);
    assert.match(task, /project\s+Project\?/);
    assert.match(task, /ext\s+String\s+@default\("\{\}"\)/);
    assert.match(task, /sourceVisible\s+Boolean\s+@default\(true\)/);
    assert.match(task, /@@unique\(\[projectId, no\]\)/);
  });
});
