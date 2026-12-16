import { readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";

/** Imports that only work on the server. `server-only` is the marker; the rest are what marked modules are built on. */
const SERVER_IMPORTS = new Set([
  "server-only",
  "@/generated/prisma/client",
  "next/headers",
  "next/server",
  "next/cache",
  "better-sqlite3",
  "@prisma/adapter-better-sqlite3",
  "@prisma/client",
  "@hocuspocus/server",
  "dotenv",
  "ioredis",
  "ws",
]);
const NODE_BUILTINS = new Set(builtinModules);

/** next.js inlines these into the client bundle; any other process.env read is undefined in the browser. */
const CLIENT_ENV = /^(?:NEXT_PUBLIC_\w+|NODE_ENV)$/;

const EXTENSIONS = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts", "/index.tsx"];
const SHARED_FILE = /-shared\.tsx?$/;
/** Long enough for one lint run to reuse the graph, short enough for an editor to notice edits in other files. */
const VERDICT_TTL_MS = 5_000;

/** Why this import makes a module server-only, or null. */
export function serverImportReason(specifier) {
  if (specifier.startsWith("node:") || NODE_BUILTINS.has(specifier) || SERVER_IMPORTS.has(specifier)) return specifier;
  return null;
}

export function isSharedFile(filename) {
  return SHARED_FILE.test(filename);
}

function isFile(filename) {
  return statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** Absolute path of a module in this repository, or null for packages and assets. */
export function resolveLocal(specifier, fromFile, srcDir) {
  let base;
  if (specifier.startsWith("@/")) base = path.join(srcDir, specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier);
  else return null;
  for (const extension of EXTENSIONS) {
    if (isFile(base + extension)) return base + extension;
  }
  return null;
}

function hasOnlyTypeSpecifiers(elements) {
  return elements.length > 0 && elements.every((element) => element.isTypeOnly);
}

function isErasedImport(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  return !clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings) && hasOnlyTypeSpecifiers(clause.namedBindings.elements);
}

function isErasedExport(node) {
  return node.isTypeOnly || (!!node.exportClause && ts.isNamedExports(node.exportClause) && hasOnlyTypeSpecifiers(node.exportClause.elements));
}

function isProcessEnv(node) {
  return ts.isPropertyAccessExpression(node) && node.name.text === "env" && ts.isIdentifier(node.expression) && node.expression.text === "process";
}

/** `process.env.SECRET` (or process.env as a whole) as written, or null for the two names the browser also gets. */
function serverEnvRead(node) {
  if (ts.isPropertyAccessExpression(node) && isProcessEnv(node.expression)) {
    return CLIENT_ENV.test(node.name.text) ? null : `process.env.${node.name.text}`;
  }
  return isProcessEnv(node) ? "process.env" : null;
}

/** Directive, runtime imports (types are erased and do not count) and server env reads of one module. */
export function parseModule(text, filename) {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, false, filename.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let directive = null;
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === "use client" || statement.expression.text === "use server") directive = statement.expression.text;
  }
  /** Runtime imports only; `start` is where the statement or call begins, so an exemption comment goes right above it. */
  const imports = [];
  const add = (specifier, node) => imports.push({ specifier, start: node.getStart(source) });
  let serverEnv = null;
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      if (!isErasedImport(node)) add(node.moduleSpecifier.text, node);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !isErasedExport(node)) add(node.moduleSpecifier.text, node);
      return;
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isRequire || node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0].text, node);
    }
    const env = serverEnvRead(node);
    if (env) serverEnv ??= { name: env, start: node.getStart(source) };
    if (ts.isPropertyAccessExpression(node) && isProcessEnv(node.expression)) return;
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { directive, imports, serverEnv };
}

const parsed = new Map();

function loadModule(filename) {
  const mtimeMs = statSync(filename).mtimeMs;
  const cached = parsed.get(filename);
  if (cached?.mtimeMs === mtimeMs) return cached.result;
  const result = parseModule(readFileSync(filename, "utf8"), filename);
  parsed.set(filename, { mtimeMs, result });
  return result;
}

/** next/* only works inside a Next request; server/ processes, seeds and AI runs load src/lib without one. */
export function isNextImport(specifier) {
  return specifier === "next" || specifier.startsWith("next/");
}

const verdicts = new Map();
const nextVerdicts = new Map();
let verdictsSince = 0;

function cachedVerdict(cache, entry, find) {
  const now = Date.now();
  if (now - verdictsSince > VERDICT_TTL_MS) {
    verdicts.clear();
    nextVerdicts.clear();
    verdictsSince = now;
  }
  if (!cache.has(entry)) cache.set(entry, find());
  return cache.get(entry);
}

/**
 * Shortest import path from a module to what makes it server-only: `[file, …, reason]`, or null when a browser can load it.
 * "use server" modules are references on the client, and client entry files are checked on their own, so neither is followed.
 */
export function serverPath(entry, srcDir) {
  return cachedVerdict(verdicts, entry, () =>
    findPath(entry, srcDir, {
      stopsAt: (file, { directive }) => isSharedFile(file) || !!directive,
      ownReason: ({ serverEnv }) => serverEnv?.name ?? null,
      importReason: serverImportReason,
    }),
  );
}

/** Shortest runtime import path from a module to a next/* API: `[file, …, "next/…"]`, or null when it loads outside Next. */
export function nextPath(entry, srcDir) {
  return cachedVerdict(nextVerdicts, entry, () =>
    findPath(entry, srcDir, {
      stopsAt: () => false,
      ownReason: () => null,
      importReason: (specifier) => (isNextImport(specifier) ? specifier : null),
    }),
  );
}

function findPath(entry, srcDir, { stopsAt, ownReason, importReason }) {
  const queue = [[entry]];
  const seen = new Set(queue[0]);
  for (const trail of queue) {
    const file = trail.at(-1);
    const loaded = loadModule(file);
    if (stopsAt(file, loaded)) continue;
    const own = ownReason(loaded);
    if (own) return [...trail, own];
    for (const { specifier } of loaded.imports) {
      const reason = importReason(specifier);
      if (reason) return [...trail, reason];
      const target = resolveLocal(specifier, file, srcDir);
      if (!target || !/\.(?:tsx?|mjs|js)$/.test(target) || seen.has(target)) continue;
      seen.add(target);
      queue.push([...trail, target]);
    }
  }
  return null;
}
