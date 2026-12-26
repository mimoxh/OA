// 静态扫描，验收测试（#33）和基线采集脚本（.scratch/oa-5tasks/collect-baseline.mjs）共用。
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/** @typedef {{ file: string, name: string }} Definition */

/**
 * 参与扫描的代码：不含生成代码、桌面与手机壳，也不含按名字列出要删的导出的那个测试文件
 * @param {string} root
 * @returns {string[]}
 */
export function codeFiles(root) {
  return ["src", "server", "tests", "scripts", "prisma", "eslint-rules"]
    .flatMap((dir) => readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile() && /\.(tsx?|mts|mjs|js)$/.test(e.name))
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((f) => !f.startsWith("src/generated/") && f !== "tests/oa-5tasks/seam-4-project-topbar.test.ts")
    .sort();
}

const load = (root, files) => new Map(files.map((f) => [f, readFileSync(path.join(root, f), "utf8")]));

/**
 * src 里名字在全部代码中只出现一次（也就是只有定义）的导出。按词统计，重名时宁可漏报；整个模块被动态 import 的也查得到
 * @param {string} root
 * @returns {Definition[]}
 */
export function unreferencedExports(root, files = codeFiles(root)) {
  const text = load(root, files);
  const words = new Map();
  for (const t of text.values()) for (const [w] of t.matchAll(/[A-Za-z_$][\w$]*/g)) words.set(w, (words.get(w) ?? 0) + 1);
  return files
    .filter((f) => f.startsWith("src/"))
    .flatMap((file) => [...text.get(file).matchAll(/^export\s+(?:async\s+)?(?:function|const|class|type|interface|enum)\s+([\w$]+)/gm)].map((m) => ({ file, name: m[1] })))
    .filter((e) => words.get(e.name) === 1);
}

/** 更短的函数（一两行的小工具）重复不算 */
const MIN_CHARS = 90;

/**
 * src 里写了不止一份的函数：去掉注释和排版后参数与函数体完全相同，名字可以不同。返回重复的组
 * @param {string} root
 * @returns {Definition[][]}
 */
export function duplicateFunctions(root, files = codeFiles(root)) {
  const printer = ts.createPrinter({ removeComments: true });
  const groups = new Map();
  for (const [file, content] of load(root, files.filter((f) => /^src\/.*\.tsx?$/.test(f)))) {
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const text = (node) => printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/g, " ");
    const visit = (node) => {
      const fn = ts.isFunctionDeclaration(node) ? node : ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) ? node.initializer : null;
      if (fn?.body && node.name && ts.isIdentifier(node.name)) {
        const key = `${fn.parameters.map(text).join(",")}=>${text(fn.body)}`;
        if (key.length >= MIN_CHARS) groups.set(key, [...(groups.get(key) ?? []), { file, name: node.name.text }]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}
