/**
 * 外部数据库能不能连：登记、测试连接与每次执行前都用这里检查。
 * - PostgreSQL、MySQL：地址规则与 HTTP 连接相同（connect/outbound.ts），解析一次、逐个检查，执行时只连检查过的地址。
 * - SQLite：按真实路径判断，不能是 OA 自己的数据库，也不能在 OA 的数据目录里，否则会绕过 OA 自身库的白名单。
 * 报错默认不带地址与路径，因为会显示给没有管理权限的人；管理页面用 label 写明地址。
 */
import "server-only";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { sqliteFilePathFromUrl } from "@/lib/db";
import type { ResolveHost } from "@/lib/im/webhook-crypto";
import { parseUrlBounded } from "@/lib/url/bounded";
import { assertOutboundHost, hostOf, resolveOutboundHost } from "../connect/outbound";

export class ExternalTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalTargetError";
  }
}

type HostTarget = { host: string; port: number; allowPrivateNetwork: boolean };
const LABEL = "数据库地址";

/** 不查 DNS 的检查，返回统一成小写的主机名或标准 IP；十进制、十六进制等 IP 写法会还原，检查才不会漏 */
export function checkDatabaseHost({ host: raw, port, allowPrivateNetwork }: HostTarget, label: (host: string) => string = () => LABEL): string {
  const bare = raw.replace(/^\[(.*)\]$/, "$1");
  const isV6 = net.isIPv6(bare);
  const url = isV6 || (raw && !/[\s/\\?#@:,%[\]]/.test(raw)) ? parseUrlBounded(`http://${isV6 ? `[${bare}]` : raw}/`) : null;
  const host = url && hostOf(url);
  if (!host) throw new ExternalTargetError("主机只填主机名或 IP，不带协议、端口和路径，例如 db.example.com");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ExternalTargetError("端口须是 1 到 65535 的整数");
  assertOutboundHost(host, label(host), allowPrivateNetwork);
  return host;
}

/** 返回主机名（用来核对证书）与检查过的全部地址。连接必须固定到这些地址 */
export async function resolveDatabaseHost(target: HostTarget, options: { resolve?: ResolveHost; label?: (host: string) => string } = {}) {
  const host = checkDatabaseHost(target, options.label);
  const addresses = await resolveOutboundHost(host, options.label?.(host) ?? LABEL, { allowPrivateNetwork: target.allowPrivateNetwork, resolve: options.resolve });
  return { host, addresses };
}

/** 链接都展开后的路径；文件不存在时只展开所在目录 */
function realPath(file: string): string {
  try {
    return fs.realpathSync.native(/*turbopackIgnore: true*/ file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(/*turbopackIgnore: true*/ realPath(parent), path.basename(file));
  }
}
const comparable = (p: string) => (process.platform === "linux" ? p : p.toLowerCase());
function isSameFile(a: string, b: string): boolean {
  if (comparable(realPath(a)) === comparable(realPath(b))) return true;
  // 硬链接与个别等价写法路径不同，按文件标识比较
  const [x, y] = [a, b].map((file) => fs.statSync(/*turbopackIgnore: true*/ file, { bigint: true, throwIfNoEntry: false }));
  return !!x && !!y && x.ino !== BigInt(0) && x.dev === y.dev && x.ino === y.ino;
}
const isInside = (file: string, dir: string) => {
  const relative = path.relative(comparable(dir), comparable(file));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** 返回可以打开的真实路径；文件必须已经存在 */
export function resolveSqliteFile(input: string): string {
  // \\server\share 会带着本机账号去连别的机器，\\.\ 是设备
  if (/^[\\/]{2}/.test(input)) throw new ExternalTargetError("SQLite 文件不能是网络路径，请填写 OA 服务器上的绝对路径");
  const windows = process.platform === "win32";
  if (!path.isAbsolute(input) || (windows && !/^[a-z]:[\\/]/i.test(input))) throw new ExternalTargetError("请填写 SQLite 文件在 OA 服务器上的绝对路径");
  if (input.split(/[\\/]/).includes("..")) throw new ExternalTargetError("SQLite 文件路径不能包含 ..");
  // Windows 会去掉文件名末尾的点和空格，冒号是备用数据流：看着是别的文件，打开的却是同一个
  if (/[\0-\x1f]/.test(input) || (windows && /:|[. ](?:[\\/]|$)/.test(input.slice(2)))) throw new ExternalTargetError("SQLite 文件路径不正确：不能含冒号或控制字符，文件名也不能以点或空格结尾");

  const own = sqliteFilePathFromUrl(process.env.DATABASE_URL ?? "file:./prisma/dev.db");
  const file = realPath(input);
  const dirs = [own && path.dirname(realPath(own)), process.env.OA_DATA_DIR, process.env.STORAGE_LOCAL_DIR, process.env.ATTACHMENT_DIR].flatMap((d) => (d ? [realPath(path.resolve(/*turbopackIgnore: true*/ d))] : []));
  // 数据库直接放在盘符根目录时，不把整个盘都当成数据目录
  if ((own && ["", "-wal", "-shm", "-journal"].some((suffix) => isSameFile(input, own + suffix))) || dirs.some((d) => d !== path.parse(d).root && isInside(file, d)))
    throw new ExternalTargetError("不能指向 OA 自己的数据库或数据目录里的文件，请用「OA 自身库」查询");
  const stat = fs.statSync(/*turbopackIgnore: true*/ file, { throwIfNoEntry: false });
  if (!stat) throw new ExternalTargetError("SQLite 文件不存在，或 OA 没有权限访问");
  if (!stat.isFile()) throw new ExternalTargetError("SQLite 路径不是文件");
  if (/-(wal|shm|journal)$/i.test(file)) throw new ExternalTargetError("请选择数据库文件本身，不能是 -wal、-shm 或 -journal");
  return file;
}
