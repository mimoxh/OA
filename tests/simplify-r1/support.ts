// OA 简化第一轮验收套件的共用工具（规格：.scratch/oa-simplify-r1/spec.md，工单：.scratch/oa-simplify-r1/issues/）。
// 工单还没实现的行为是真实断言，标 { todo: "#NN …" }，pnpm test 保持绿；实现一张工单时先删掉它的 todo（变红），再让它通过。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export const ROOT = path.resolve(__dirname, "../..");

export function exists(rel: string): boolean {
  return fs.existsSync(path.join(ROOT, rel));
}

export function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

/** rel 目录下（递归）的 .ts / .tsx 文件，仓库相对路径，按字母序；目录不存在时为空 */
export function sourceFiles(rel: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const p = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "generated") walk(p);
      } else if (/\.tsx?$/.test(entry.name)) {
        out.push(p);
      }
    }
  };
  if (exists(rel)) walk(rel);
  return out.sort();
}

/** 文件里 import / export … from / import() / require() 用到的模块说明符（含 import type） */
export function moduleSpecifiers(rel: string): string[] {
  return ts.preProcessFile(read(rel), true, true).importedFiles.map((f) => f.fileName);
}

/** dirs 下所有源文件里说明符匹配 pattern 的导入，格式「文件 → 说明符」 */
export function importsMatching(dirs: readonly string[], pattern: RegExp): string[] {
  return dirs
    .flatMap((d) => sourceFiles(d))
    .flatMap((f) => moduleSpecifiers(f).filter((s) => pattern.test(s)).map((s) => `${f} → ${s}`));
}

/** 按名字导入本轮新建的公共模块；模块还不存在时按「缺少导出」失败，验收测试先提交也不影响类型检查 */
export async function loadModule<T>(specifier: string, names: readonly (keyof T & string)[]): Promise<T> {
  let mod: Record<string, unknown> = {};
  try {
    mod = (await import(specifier)) as Record<string, unknown>;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "MODULE_NOT_FOUND" && code !== "ERR_MODULE_NOT_FOUND") throw e;
  }
  for (const name of names) assert.notEqual(mod[name], undefined, `${specifier} 应导出 ${name}`);
  return mod as T;
}
