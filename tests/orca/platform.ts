// 跨平台测试辅助：Windows 非特权模式下 fs.symlinkSync 会抛 EPERM，目录改用 junction（无需特权），
// 文件软链退化为「经由目录 junction 的路径」——同样让调用路径与真实路径不一致，断言语义等价。
import fs from "node:fs";
import path from "node:path";

/** 目录软链：Windows 用 junction（要求绝对路径目标），其余平台忽略 type 参数。 */
export function symlinkDir(target: string, linkPath: string): void {
  fs.symlinkSync(path.resolve(target), linkPath, "junction");
}

/**
 * 给文件造一个「软链入口」并返回应当使用的路径。
 * 能建文件软链就建；Windows 无权限（EPERM）时，在 linkPath 旁建一个指向目标所在目录的 junction，返回 junction 内的同名文件路径。
 */
export function symlinkFileOrJunction(targetFile: string, linkPath: string): string {
  const target = path.resolve(targetFile);
  try {
    fs.symlinkSync(target, linkPath, "file");
    return linkPath;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw e;
    const junction = `${linkPath}.dir`;
    symlinkDir(path.dirname(target), junction);
    return path.join(junction, path.basename(target));
  }
}

/** 必须把 linkPath 本身变成非普通文件时使用：优先文件软链，Windows 无权限时退化为指向目标目录的 junction。 */
export function symlinkFileOrJunctionAtPath(targetFile: string, linkPath: string): void {
  const target = path.resolve(targetFile);
  try {
    fs.symlinkSync(target, linkPath, "file");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw e;
    symlinkDir(path.dirname(target), linkPath);
  }
}
