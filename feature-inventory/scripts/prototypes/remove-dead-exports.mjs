// 原型 P1 的改码脚本：删除 data/unused-exports.json 里「生产代码与测试都不 import、本文件内也不再引用」的导出声明。
// 只处理 localRefs === 0 && !usedByTests 的条目；可用 --skip-feature=orca 跳过某功能（在研分支冲突风险）。
// 用法：node remove-dead-exports.mjs <目标工作树> [--skip-feature=a,b] [--only-feature=a,b] [--dry]
import ts from "typescript";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { readJson } from "../lib.mjs";

const [, , target, ...flags] = process.argv;
const skip = new Set((flags.find((f) => f.startsWith("--skip-feature=")) ?? "=").split("=")[1].split(",").filter(Boolean));
const only = new Set((flags.find((f) => f.startsWith("--only-feature=")) ?? "=").split("=")[1].split(",").filter(Boolean));
const dry = flags.includes("--dry");
const items = readJson("unused-exports.json").filter((u) => u.localRefs === 0 && !u.usedByTests && !skip.has(u.feature) && (!only.size || only.has(u.feature)));
const byFile = Map.groupBy(items, (u) => u.file);
const removed = [];
const kept = [];

for (const [file, list] of byFile) {
  const abs = path.join(target, file);
  if (!existsSync(abs)) continue;
  let text = readFileSync(abs, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : undefined);
  const names = new Set(list.map((u) => u.name));
  const cuts = []; // [start, end, replacement]
  for (const st of sf.statements) {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    const exported = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && !ts.isVariableStatement(st) && st.name && names.has(st.name.text)) {
      cuts.push([st.getFullStart(), st.getEnd(), ""]);
      removed.push(`${file}:${st.name.text}`);
      names.delete(st.name.text);
    } else if (exported && ts.isVariableStatement(st)) {
      const decls = st.declarationList.declarations;
      const dead = decls.filter((d) => ts.isIdentifier(d.name) && names.has(d.name.text));
      if (dead.length && dead.length === decls.length) {
        cuts.push([st.getFullStart(), st.getEnd(), ""]);
        for (const d of dead) {
          removed.push(`${file}:${d.name.text}`);
          names.delete(d.name.text);
        }
      }
    } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      const els = st.exportClause.elements;
      const keep = els.filter((e) => !names.has(e.name.text));
      if (keep.length === els.length) continue;
      for (const e of els) if (names.has(e.name.text)) {
        removed.push(`${file}:${e.name.text}`);
        names.delete(e.name.text);
      }
      if (keep.length === 0) cuts.push([st.getFullStart(), st.getEnd(), ""]);
      else cuts.push([st.exportClause.getStart(), st.exportClause.getEnd(), `{ ${keep.map((e) => e.getText()).join(", ")} }`]);
    }
  }
  for (const n of names) kept.push(`${file}:${n}`);
  cuts.sort((a, b) => b[0] - a[0]);
  for (const [s, e, r] of cuts) text = text.slice(0, s) + r + text.slice(e);
  if (!dry && cuts.length) writeFileSync(abs, text);
}
console.log(JSON.stringify({ removed: removed.length, notHandled: kept }, null, 2));
if (dry) console.log(removed.join("\n"));
