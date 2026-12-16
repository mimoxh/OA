// 静态引用分析：用 TypeScript 编译器 API 解析 import / export / 动态 import / re-export，
// 按 tsconfig 的 paths(@/*) 解析模块，产出：
//   data/import-graph.json   文件级依赖边、每文件被引用数、外部包使用
//   data/coupling.json       功能级耦合矩阵（A 的文件 import 了 B 的文件的边数）
//   data/dead-files.json     非入口、生产代码中零引用的文件（只被测试引用的单列）
//   data/unused-exports.json 生产代码与测试都没有 import 的导出名
//   data/deps-usage.json     package.json 依赖 → 引用它的文件数 / 功能
// 用法：node feature-inventory/scripts/static-graph.mjs
import ts from "typescript";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { ROOT, trackedFiles, featureOf, writeJson } from "./lib.mjs";

const SRC_RE = /\.(ts|tsx|mts|mjs|js|cjs)$/;
const files = trackedFiles().filter(
  (f) => SRC_RE.test(f) && !f.startsWith("src/generated/") && !f.includes("/node_modules/") && !f.startsWith("desktop/dist/") && !f.startsWith("mobile/www/") && !f.endsWith(".d.ts"),
);
const fileSet = new Set(files);

const cfg = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile).config, ts.sys, ROOT);
const options = { ...cfg.options, allowJs: true };
const host = ts.createCompilerHost(options);

/** Next.js 约定文件与进程入口：即使无人 import 也不算死代码 */
const NEXT_CONVENTION = /(^|\/)(page|layout|route|loading|error|global-error|not-found|template|default|manifest|robots|sitemap|icon|opengraph-image|proxy|middleware|instrumentation)\.(tsx?|mjs|js)$/;
const PKG = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const scriptText = Object.values(PKG.scripts).join(" ");
function isEntry(f) {
  if (f.startsWith("src/app/") && NEXT_CONVENTION.test(f)) return true;
  if (f === "src/proxy.ts" || f === "next.config.ts" || f === "prisma.config.ts" || f === "eslint.config.mjs") return true;
  if (f.startsWith("tests/") || f.startsWith("scripts/") || f.startsWith("prisma/seed/") || f.startsWith("eslint-rules/")) return true;
  if (f.startsWith("desktop/") || f.startsWith("mobile/") || f.startsWith(".agents/") || f.startsWith(".claude/")) return true;
  if (/^server\/(collab|realtime)\.ts$/.test(f) || /^server\/(standalone|desktop)\/main\.ts$/.test(f)) return true;
  if (scriptText.includes(f)) return true;
  return false;
}

const resolveCache = new Map();
function resolve(spec, from) {
  const key = `${spec}\0${path.dirname(from)}`;
  if (resolveCache.has(key)) return resolveCache.get(key);
  let out;
  const r = ts.resolveModuleName(spec, path.join(ROOT, from), options, host).resolvedModule;
  if (r && !r.isExternalLibraryImport) {
    const rel = path.relative(ROOT, r.resolvedFileName).split(path.sep).join("/");
    out = fileSet.has(rel) ? { file: rel } : rel.startsWith("src/generated/") ? { generated: true } : { file: rel, untracked: true };
  } else if (spec.startsWith(".") || spec.startsWith("@/")) {
    // 非 TS 资源（css 等）或未解析
    const guess = spec.startsWith("@/") ? path.join("src", spec.slice(2)) : path.join(path.dirname(from), spec);
    const rel = guess.split(path.sep).join("/");
    out = existsSync(path.join(ROOT, rel)) ? { asset: rel } : { unresolved: spec };
  } else {
    const parts = spec.replace(/^node:/, "node:").split("/");
    out = { pkg: spec.startsWith("node:") ? "node:" : spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0] };
  }
  resolveCache.set(key, out);
  return out;
}

const edges = []; // {from, to, names: string[] | "*"}
const pkgUse = new Map(); // pkg -> Set(file)
const exportsOf = new Map(); // file -> Map(name -> {line, localRefs})
const unresolved = [];

function addPkg(pkg, f) {
  if (!pkgUse.has(pkg)) pkgUse.set(pkg, new Set());
  pkgUse.get(pkg).add(f);
}

for (const f of files) {
  const text = readFileSync(path.join(ROOT, f), "utf8");
  const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : undefined);
  const exp = new Map();
  const addExp = (name, node) => exp.set(name, { line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
  const link = (spec, names) => {
    const r = resolve(spec, f);
    if (r.file && !r.untracked) edges.push({ from: f, to: r.file, names });
    else if (r.pkg) addPkg(r.pkg, f);
    else if (r.unresolved) unresolved.push({ from: f, spec });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const c = node.importClause;
      let names = [];
      if (!c) names = []; // side-effect import
      else {
        if (c.name) names.push("default");
        if (c.namedBindings) {
          if (ts.isNamespaceImport(c.namedBindings)) names = "*";
          else for (const el of c.namedBindings.elements) names.push((el.propertyName ?? el.name).text);
        }
      }
      link(node.moduleSpecifier.text, names);
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        if (!node.exportClause) {
          link(node.moduleSpecifier.text, "*re");
        } else if (ts.isNamespaceExport(node.exportClause)) {
          link(node.moduleSpecifier.text, "*");
          addExp(node.exportClause.name.text, node);
        } else {
          link(node.moduleSpecifier.text, node.exportClause.elements.map((el) => (el.propertyName ?? el.name).text));
          for (const el of node.exportClause.elements) addExp(el.name.text, el);
        }
      } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) addExp(el.name.text, el);
      }
    } else if (ts.isExportAssignment(node)) {
      addExp("default", node);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      link(node.arguments[0].text, "*");
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      link(node.arguments[0].text, "*");
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      link(node.moduleReference.expression.text, "*");
    }
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    if (mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && node.parent === sf) {
      const isDefault = mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (isDefault) addExp("default", node);
      else if (ts.isVariableStatement(node)) {
        for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) addExp(d.name.text, d);
      } else if (node.name && ts.isIdentifier(node.name)) addExp(node.name.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const [name, info] of exp) {
    const re = new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`, "g");
    info.localRefs = name === "default" ? 0 : (text.match(re)?.length ?? 1) - 1;
  }
  exportsOf.set(f, exp);
}

// ---- 被引用统计 ----
const importers = new Map(files.map((f) => [f, { prod: new Set(), test: new Set() }]));
for (const e of edges) {
  const slot = importers.get(e.to);
  if (!slot || e.from === e.to) continue;
  (e.from.startsWith("tests/") || /\.test\.tsx?$/.test(e.from) ? slot.test : slot.prod).add(e.from);
}

// 导出使用：名字级；"*" 视为全部使用；"*re"（export * from）把被 re-export 文件的使用并入转出文件
const usedNames = new Map(files.map((f) => [f, { prod: new Set(), test: new Set() }]));
const reexports = edges.filter((e) => e.names === "*re");
for (const e of edges) {
  if (e.names === "*re") continue;
  const slot = usedNames.get(e.to);
  if (!slot) continue;
  const bucket = e.from.startsWith("tests/") || /\.test\.tsx?$/.test(e.from) ? slot.test : slot.prod;
  if (e.names === "*") bucket.add("*");
  else for (const n of e.names) bucket.add(n);
}
for (let i = 0; i < 5; i++) {
  for (const e of reexports) {
    const src = usedNames.get(e.from);
    const dst = usedNames.get(e.to);
    if (!src || !dst) continue;
    for (const k of ["prod", "test"]) for (const n of src[k]) dst[k].add(n);
  }
}

// ---- 功能级耦合 ----
const coupling = {};
for (const e of edges) {
  const a = featureOf(e.from);
  const b = featureOf(e.to);
  if (a === b) continue;
  coupling[a] ??= {};
  coupling[a][b] = (coupling[a][b] ?? 0) + 1;
}

// ---- 死文件 ----
const dead = [];
const testOnly = [];
for (const f of files) {
  if (isEntry(f)) continue;
  const imp = importers.get(f);
  if (imp.prod.size === 0 && imp.test.size === 0) dead.push({ file: f, feature: featureOf(f), loc: readFileSync(path.join(ROOT, f), "utf8").split("\n").filter((l) => l.trim()).length });
  else if (imp.prod.size === 0) testOnly.push({ file: f, feature: featureOf(f), testImporters: [...imp.test] });
}

// ---- 未使用导出 ----
const NEXT_EXPORTS = new Set(["default", "metadata", "generateMetadata", "generateStaticParams", "viewport", "dynamic", "revalidate", "runtime", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "config", "maxDuration", "fetchCache", "preferredRegion"]);
const unusedExports = [];
for (const f of files) {
  if (!f.startsWith("src/") && !f.startsWith("server/")) continue;
  const used = usedNames.get(f);
  if (used.prod.has("*")) continue;
  const conv = isEntry(f);
  for (const [name, info] of exportsOf.get(f)) {
    if (conv && NEXT_EXPORTS.has(name)) continue;
    if (used.prod.has(name)) continue;
    unusedExports.push({ file: f, feature: featureOf(f), name, line: info.line, usedByTests: used.test.has(name) || used.test.has("*"), localRefs: info.localRefs });
  }
}

// ---- 依赖使用 ----
const deps = { ...PKG.dependencies, ...PKG.devDependencies };
const depsUsage = Object.keys(deps)
  .sort()
  .map((d) => {
    const users = [...(pkgUse.get(d) ?? [])];
    const prod = users.filter((u) => !u.startsWith("tests/"));
    return {
      name: d,
      version: deps[d],
      dev: !(d in (PKG.dependencies ?? {})),
      importingFiles: users.length,
      prodFiles: prod.length,
      features: [...new Set(prod.map(featureOf))].sort(),
      inScripts: scriptText.includes(d.replace(/^@[^/]+\//, "")),
    };
  });

writeJson("import-graph.json", {
  files: files.length,
  edges: edges.length,
  perFile: Object.fromEntries(files.map((f) => [f, { feature: featureOf(f), prodImporters: importers.get(f).prod.size, testImporters: importers.get(f).test.size, entry: isEntry(f) }])),
  edgeList: edges.map((e) => [e.from, e.to]),
  unresolved,
});
writeJson("coupling.json", coupling);
writeJson("dead-files.json", { dead: dead.sort((a, b) => b.loc - a.loc), testOnly });
writeJson("unused-exports.json", unusedExports);
writeJson("deps-usage.json", depsUsage);
console.log(`files=${files.length} edges=${edges.length} dead=${dead.length} testOnly=${testOnly.length} unusedExports=${unusedExports.length} unresolved=${unresolved.length}`);
