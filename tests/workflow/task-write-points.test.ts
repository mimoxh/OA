// PRJ001-31 B7：src/ 里直接写任务状态 / 负责人的地方都必须在同一段代码里发出工作流事件，或登记在白名单里说明原因
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

/** 不触发工作流的写入，键为「文件#所在函数」 */
const ALLOWED: Record<string, string> = {
  "src/lib/orca/v3/legacy-fold.ts#moveBot": "把旧虚拟用户的任务归并到同一个 Bot 的新虚拟用户，负责人没有变",
};

const WRITES = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert"]);
const FIELDS = new Set(["status", "assigneeId", "assignee"]);
/** Prisma 模型里指向 Task 的列表关系，可以嵌套写入 */
const RELATIONS = new Set([...readFileSync("prisma/schema.prisma", "utf8").matchAll(/^ {2}(\w+)\s+Task\[\]/gm)].map((m) => m[1]));

const nameOf = (n: ts.PropertyName | undefined) => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : "");
const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) ? unwrap(e.expression) : e);

/** data 是否可能改到状态或负责人；看不出内容（变量、展开的变量）时按会改到处理 */
function touchesFields(expr: ts.Expression): boolean {
  const e = unwrap(expr);
  if (ts.isConditionalExpression(e)) return touchesFields(e.whenTrue) || touchesFields(e.whenFalse);
  if (!ts.isObjectLiteralExpression(e)) return true;
  return e.properties.some((p) => (ts.isSpreadAssignment(p) ? touchesFields(p.expression) : FIELDS.has(nameOf(p.name))));
}

function writesTask(node: ts.Node): boolean {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITES.has(node.expression.name.text)) {
    const target = node.expression.expression;
    if (!ts.isPropertyAccessExpression(target) || target.name.text !== "task") return false;
    if (/^(create|upsert)/.test(node.expression.name.text)) return true;
    const arg = node.arguments[0] && unwrap(node.arguments[0]);
    if (!arg || !ts.isObjectLiteralExpression(arg)) return true;
    const data = arg.properties.find((p) => nameOf(p.name) === "data");
    return !data || !ts.isPropertyAssignment(data) || touchesFields(data.initializer);
  }
  // 经其他模型嵌套写入：{ tasks: { create: … } }
  if (ts.isPropertyAssignment(node) && RELATIONS.has(nameOf(node.name)) && ts.isObjectLiteralExpression(node.initializer)) return node.initializer.properties.some((p) => WRITES.has(nameOf(p.name)));
  // 原生 SQL
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node) || ts.isStringLiteral(node)) {
    const sql = node.getText();
    return /INSERT\s+INTO\s+"?Task"?[\s(]/i.test(sql) || (/UPDATE\s+"?Task"?\s+SET/i.test(sql) && /"?(status|assigneeId)"?\s*=/i.test(sql.replace(/\sWHERE\s[^]*/i, "")));
  }
  return false;
}

function emits(node: ts.Node): boolean {
  return (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "emitWorkflowEvent") || !!ts.forEachChild(node, (c) => emits(c) || undefined);
}

/** 写入之后、同一个语句块里有没有发事件。放在外层或别的分支里不算，那样可能漏掉这一次写入 */
function emitsAfter(write: ts.Node): boolean {
  let statement: ts.Node = write;
  while (statement.parent && !ts.isBlock(statement.parent) && !ts.isSourceFile(statement.parent)) statement = statement.parent;
  const block = statement.parent as ts.Block | ts.SourceFile;
  return block.statements.slice(block.statements.indexOf(statement as ts.Statement) + 1).some(emits);
}

function functionOf(node: ts.Node): string {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return nameOf(n.name as ts.PropertyName);
    if (ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) && ts.isIdentifier(n.name)) return n.name.text;
  }
  return "(模块)";
}

function scan(file: string, content: string) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: { key: string; line: number; ok: boolean }[] = [];
  const visit = (node: ts.Node) => {
    if (writesTask(node)) found.push({ key: `${file}#${functionOf(node)}`, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, ok: emitsAfter(node) });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("任务状态 / 负责人写入点", () => {
  const files = readdirSync("src", { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
    .map((e) => path.join(e.parentPath, e.name).split(path.sep).join("/"))
    .filter((f) => !f.startsWith("src/generated/"));
  const found = files.flatMap((f) => scan(f, readFileSync(f, "utf8")));

  it("全部接入 emitWorkflowEvent，或登记在白名单", () => {
    const missing = found.filter((w) => !w.ok && !Object.hasOwn(ALLOWED, w.key)).map((w) => `${w.key}（第 ${w.line} 行）`);
    assert.deepEqual(missing, [], "写入任务状态或负责人后，在同一事务、同一语句块里调用 emitWorkflowEvent（src/lib/workflow/server/events.ts）；确实不该触发的登记到 ALLOWED 并写明原因");
  });

  it("扫描到了已知的写入点；白名单没有过期条目", () => {
    const keys = new Set(found.map((w) => w.key));
    for (const key of ["src/lib/pms/service.ts#createTask", "src/lib/pms/service.ts#updateTask", "src/lib/pms/service.ts#moveTaskToProjectLocked", "src/lib/ai/drafts.ts#create_task", "src/lib/orca/task-loop.ts#applyTaskCommandComplete", "src/lib/orca/bot-member-cascade.ts#cascadeBotLeavesProject", ...Object.keys(ALLOWED)])
      assert.ok(keys.has(key), key);
    assert.ok(RELATIONS.has("tasks"));
  });

  it("能拦住各种写法，不误报无关字段", () => {
    const bad = [
      `await tx.task.update({ where: { id }, data: { status: "DONE" } });`,
      `await tx.task\n  .updateMany({ where: {}, data: { assigneeId: null } });`,
      `await tx.task.update({ where: { id }, data });`,
      `await tx.task.update({ where: { id }, data: { ...patch } });`,
      `await tx.task.update({ where: { id }, data: { no, ...(x ? { assigneeId: null } : {}) } });`,
      `await tx.task.create({ data: { title } });`,
      `await tx.project.update({ where: { id }, data: { tasks: { updateMany: { where: {}, data: { status: "DONE" } } } } });`,
      'await tx.$executeRaw`UPDATE "Task" SET "status" = ${s} WHERE "id" = ${id}`;',
      `await emitWorkflowEvent(tx, e); await tx.task.update({ where: { id }, data: { status } });`,
      `if (a) { await tx.task.update({ where: { id }, data: { status } }); } await emitWorkflowEvent(tx, e);`,
    ];
    for (const code of bad) assert.deepEqual(scan("x.ts", `async function f() { ${code} }`).map((w) => w.ok), [false], code);
    const good = [
      `await tx.task.update({ where: { id }, data: { description } });`,
      `await tx.task.update({ where: { id, status: "TODO" }, data: { no, ...(x ? { typeId: null } : {}) } });`,
      'await tx.$executeRaw`UPDATE "Task" SET "sortOrder" = 1 WHERE "status" = ${s}`;',
      `await tx.taskOrcaRun.update({ where: { id }, data: { status } });`,
    ];
    for (const code of good) assert.deepEqual(scan("x.ts", `async function f() { ${code} }`), [], code);
    assert.deepEqual(scan("x.ts", `async function f() { const t = await tx.task.create({ data }); await emitWorkflowEvent(tx, e); }`).map((w) => w.ok), [true]);
  });
});
