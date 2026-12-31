/**
 * 外部数据库能不能连：登记时与每次执行前都用这里检查。
 * - PostgreSQL、MySQL：解析一次域名，逐个检查地址，执行时只连检查过的地址。云元数据与链路本地地址始终拦截。
 * - SQLite：按真实路径判断，不能是 OA 自己的数据库，也不能在 OA 的数据目录里，否则会绕过 OA 自身库的白名单。
 * 报错会显示给没有管理权限的人，不带地址与路径。
 */
import "server-only";
import { lookup } from "node:dns/promises";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { sqliteFilePathFromUrl } from "@/lib/db";
import { isLinkLocalAddress, isMetadataAddress, isMetadataHost, isPrivateAddress, isPrivateHostname, type ResolveHost } from "@/lib/im/webhook-crypto";

export class ExternalTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalTargetError";
  }
}

const METADATA = "数据库地址指向云元数据或链路本地地址，已拦截（该限制不可放行）";
const PRIVATE = "数据库地址指向内网、环回或保留地址，已拦截。如果是可信的内网数据库，请管理员在连接中允许访问内网";

/** 返回检查过的全部地址 */
export async function resolveDatabaseHost(target: { host: string; port: number; allowPrivateNetwork: boolean }, resolve: ResolveHost = (host) => lookup(host, { all: true, verbatim: true })): Promise<string[]> {
  const { host, port, allowPrivateNetwork: allowPrivate } = target;
  if (!isIP(host) && !/^[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,252})$/.test(host)) throw new ExternalTargetError("数据库主机名不正确");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ExternalTargetError("数据库端口不正确");
  if (isMetadataHost(host)) throw new ExternalTargetError(METADATA);
  if (!isIP(host) && !allowPrivate && isPrivateHostname(host)) throw new ExternalTargetError(PRIVATE);
  const found = isIP(host) ? [host] : (await resolve(host).catch(() => [])).map((a) => a.address);
  if (!found.length) throw new ExternalTargetError("数据库主机名解析失败");
  for (const ip of found) {
    if (isMetadataAddress(ip) || isLinkLocalAddress(ip)) throw new ExternalTargetError(METADATA);
    if (!allowPrivate && isPrivateAddress(ip)) throw new ExternalTargetError(PRIVATE);
  }
  return found;
}

const realpath = (p: string): string | null => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
const comparable = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
const isInside = (file: string, dir: string) => {
  const relative = path.relative(comparable(dir), comparable(file));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** 返回可以打开的真实路径 */
export function resolveSqliteFile(input: string): string {
  // \\server\share 会带着本机账号去连别的机器，\\.\ 是设备；盘符以外的冒号是 NTFS 的附加数据流
  const rest = process.platform === "win32" ? input.replace(/^[A-Za-z]:(?=[\\/])/, "") : input;
  if (!path.isAbsolute(input) || /^[\\/]{2}/.test(input) || /[\0-\x1f]/.test(input) || (process.platform === "win32" && (rest === input || rest.includes(":")))) {
    throw new ExternalTargetError("SQLite 文件要填本机的绝对路径");
  }
  if (input.split(/[\\/]/).includes("..")) throw new ExternalTargetError("SQLite 文件路径不能包含 ..");
  const file = realpath(input);
  const stat = file && fs.statSync(file, { bigint: true });
  if (!file || !stat || !stat.isFile()) throw new ExternalTargetError("找不到这个 SQLite 文件");
  if (/-(wal|shm|journal)$/i.test(file)) throw new ExternalTargetError("请选择数据库文件本身，不能是 -wal、-shm 或 -journal");

  const own = realpath(sqliteFilePathFromUrl(process.env.DATABASE_URL ?? "file:./prisma/dev.db") ?? "");
  const dirs = [own && path.dirname(own), process.env.OA_DATA_DIR, process.env.STORAGE_LOCAL_DIR, process.env.ATTACHMENT_DIR].flatMap((d) => (d ? (realpath(d) ?? []) : []));
  const sameFile = [own, own && `${own}-wal`].some((p) => {
    const s = p ? fs.statSync(p, { bigint: true, throwIfNoEntry: false }) : undefined;
    return !!s && s.dev === stat.dev && s.ino === stat.ino;
  });
  // 数据库直接放在盘符根目录时，不把整个盘都当成数据目录
  if (sameFile || dirs.some((d) => d !== path.parse(d).root && isInside(file, d))) throw new ExternalTargetError("不能连接 OA 自己的数据库或数据目录里的文件，请用「OA 自身库」查询");
  return file;
}
