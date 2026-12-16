// 删码后的连带清理：读 eslint JSON 输出里的 no-unused-vars，删掉没人用的 import 说明符与顶层未导出声明，循环到收敛。
// 用法：node prune-unused.mjs <工作树> [文件...]（不给文件时只处理 git diff 里改过的文件）
import ts from "typescript";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [, , wt, ...given] = process.argv;
const files =
  given.length > 0
    ? given
    : execFileSync("git", ["diff", "--name-only", "--diff-filter=M", "HEAD"], { cwd: wt, encoding: "utf8" })
        .split("\n")
        .filter((f) => /\.(ts|tsx)$/.test(f));

for (let round = 0; round < 6; round++) {
  let out;
  try {
    out = execFileSync("pnpm", ["exec", "eslint", "-f", "json", ...files], { cwd: wt, encoding: "utf8", maxBuffer: 1 << 28 });
  } catch (e) {
    out = e.stdout;
  }
  const res = JSON.parse(out);
  let changed = 0;
  for (const r of res) {
    const unused = new Set(r.messages.filter((m) => m.ruleId === "@typescript-eslint/no-unused-vars").map((m) => m.message.match(/'([^']+)'/)?.[1]).filter(Boolean));
    if (!unused.size) continue;
    let text = readFileSync(r.filePath, "utf8");
    const sf = ts.createSourceFile(r.filePath, text, ts.ScriptTarget.Latest, true, r.filePath.endsWith("x") ? ts.ScriptKind.TSX : undefined);
    const cuts = [];
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && st.importClause) {
        const c = st.importClause;
        const named = c.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : [];
        const keepNamed = named.filter((e) => !unused.has(e.name.text));
        const keepDefault = c.name && !unused.has(c.name.text) ? c.name.text : null;
        const ns = c.namedBindings && ts.isNamespaceImport(c.namedBindings) ? c.namedBindings.name.text : null;
        const keepNs = ns && !unused.has(ns) ? ns : null;
        if (keepNamed.length === named.length && (!c.name || keepDefault) && (!ns || keepNs)) continue;
        if (!keepNamed.length && !keepDefault && !keepNs) {
          cuts.push([st.getFullStart(), st.getEnd(), ""]);
          continue;
        }
        const parts = [];
        if (keepDefault) parts.push(keepDefault);
        if (keepNs) parts.push(`* as ${keepNs}`);
        if (keepNamed.length) parts.push(`{ ${keepNamed.map((e) => e.getText()).join(", ")} }`);
        const typeOnly = c.isTypeOnly ? "type " : "";
        cuts.push([st.getStart(), st.getEnd(), `import ${typeOnly}${parts.join(", ")} from ${st.moduleSpecifier.getText()};`]);
      } else {
        const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
        if (mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
        if (ts.isVariableStatement(st)) {
          const ds = st.declarationList.declarations;
          if (ds.every((d) => ts.isIdentifier(d.name) && unused.has(d.name.text))) cuts.push([st.getFullStart(), st.getEnd(), ""]);
        } else if ((ts.isFunctionDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isClassDeclaration(st)) && st.name && unused.has(st.name.text)) {
          cuts.push([st.getFullStart(), st.getEnd(), ""]);
        }
      }
    }
    cuts.sort((a, b) => b[0] - a[0]);
    for (const [s, e, rep] of cuts) text = text.slice(0, s) + rep + text.slice(e);
    if (cuts.length) {
      writeFileSync(r.filePath, text);
      changed += cuts.length;
      console.log(`round ${round}: ${path.relative(wt, r.filePath)} -${cuts.length}`);
    }
  }
  if (!changed) break;
}
