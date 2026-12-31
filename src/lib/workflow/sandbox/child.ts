/**
 * 在独立子进程里执行不可信的代码与查询（入口在 server/workers）。
 *
 * - 不经过 shell，环境变量清空：子进程读不到数据库地址与密钥。
 * - 本进程内最多同时 MAX_CHILDREN 个，其余排队；排队的时间计入 timeoutMs。
 * - 超时、输出超限、取消时强制结束，并等子进程真正退出后才返回。
 * - 本进程退出时一并清理；本进程被强制结束时，内置入口发现 fd 3 断开后自行退出（server/workers/io.mjs）。
 */
import "server-only";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const MAX_CHILDREN = 2;
const STDERR_MAX = 4_000;

export type SandboxEntry = "workflow-js" | "workflow-sql";
export type SandboxLimits = {
  /** 从调用时算起，包含排队 */
  timeoutMs: number;
  maxOutputBytes: number;
  memoryMb: number;
  signal?: AbortSignal;
  /** 开始执行后不再理会 signal，只有排队时可以取消。用于有副作用的任务：中途结束就不知道做没做 */
  finishOnceStarted?: boolean;
};
/**
 * failed：子进程正常报告的错误（脚本抛错、SQL 不合法、连不上），message 可以直接给用户看。
 * unknown：子进程报告写入已经发出，但不知道结果。
 */
export type SandboxErrorCode = "timeout" | "crashed" | "memory" | "output_limit" | "invalid_output" | "failed" | "unknown" | "aborted";
/** 子进程可以报告的类别 */
const REPLY_CODES: ReadonlySet<unknown> = new Set<SandboxErrorCode>(["memory", "timeout", "output_limit", "failed", "unknown"]);

export class SandboxError extends Error {
  /** 子进程已经启动过。为 false 时任务一定没有执行 */
  started = false;

  /** detail 是子进程的错误输出，只用于日志 */
  constructor(
    readonly code: SandboxErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "SandboxError";
  }
}

type Waiter = { start: () => void; drop: () => void };
type State = { active: number; children: Set<ChildProcess>; waiting: Waiter[]; stopped: boolean };

// 桌面与 Docker 里 Next 与实时服务在同一个进程，但各有一份打包后的本模块；名额要共用
const KEY = Symbol.for("oa.workflow.sandbox");
const shared = globalThis as { [KEY]?: State };

function state(): State {
  if (!shared[KEY]) {
    shared[KEY] = { active: 0, children: new Set(), waiting: [], stopped: false };
    process.once("exit", killAll);
  }
  return shared[KEY];
}

function killAll() {
  for (const child of state().children) child.kill("SIGKILL");
}

/** 正在运行的子进程 pid */
export const runningChildren = (): number[] => [...state().children].flatMap((c) => c.pid ?? []);

/**
 * 服务退出时调用：结束全部子进程，丢弃排队的，之后也不再启动。
 * 没完成的调用不再返回结果，否则会把被退出打断的节点记成失败；它们与其他执行中的节点一样，等租约过期后重新执行。
 */
export function stopSandbox(): void {
  const s = state();
  s.stopped = true;
  for (const w of s.waiting.splice(0)) w.drop();
  killAll();
}

/** 内置入口按名称查找；绝对路径只供测试使用，不能来自用户输入 */
function entryArgs(entry: string): string[] {
  if (path.isAbsolute(entry)) return [entry];
  // 打包后与启动脚本（oa-standalone.mjs / oa-server.mjs）在同一目录
  const bundled = process.argv[1] && path.join(path.dirname(path.resolve(process.argv[1])), `oa-${entry}.mjs`);
  if (bundled && fs.existsSync(bundled)) return [bundled];
  const source = path.resolve("server/workers", `${entry}.ts`);
  if (/^[\w-]+$/.test(entry) && fs.existsSync(source)) return ["--experimental-strip-types", source];
  throw new Error(`找不到沙箱入口 ${entry}`);
}

/** Windows 上 libuv 会把下列变量从父进程补进来，只能用空值盖住；系统目录是加载系统库必需的 */
function childEnv(): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return {} as NodeJS.ProcessEnv;
  const blank = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE"];
  const system = ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR"].map((k) => [k, process.env[k] ?? ""]);
  return Object.fromEntries([...blank.map((k) => [k, ""]), ...system]) as NodeJS.ProcessEnv;
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} 秒`;
const aborted = () => new SandboxError("aborted", "已取消执行");

/** 占一个名额。没有空位时排队，到 deadline 还没排到就放弃 */
function acquire(s: State, deadline: number, limits: SandboxLimits): Promise<void> {
  if (s.active < MAX_CHILDREN) {
    s.active++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const leave = () => {
      clearTimeout(timer);
      limits.signal?.removeEventListener("abort", onAbort);
    };
    const giveUp = (e: SandboxError) => {
      leave();
      s.waiting.splice(s.waiting.indexOf(waiter), 1);
      reject(e);
    };
    const onAbort = () => giveUp(aborted());
    const timer = setTimeout(() => giveUp(new SandboxError("timeout", `排队等待执行超过 ${seconds(limits.timeoutMs)}`)), deadline - Date.now());
    const waiter: Waiter = {
      start: () => {
        leave();
        resolve();
      },
      drop: leave,
    };
    limits.signal?.addEventListener("abort", onAbort);
    s.waiting.push(waiter);
  });
}

function release(s: State) {
  const next = s.waiting.shift();
  // 名额直接转给下一个
  if (next) next.start();
  else s.active--;
}

/** 执行一次并返回子进程给出的值；失败时抛 SandboxError */
export async function runInChild(entry: SandboxEntry | (string & {}), payload: unknown, limits: SandboxLimits): Promise<unknown> {
  const deadline = Date.now() + limits.timeoutMs;
  const args = entryArgs(entry);
  if (limits.signal?.aborted) throw aborted();
  const s = state();
  if (s.stopped) return new Promise(() => {});
  await acquire(s, deadline, limits);
  try {
    return await execute(s, args, payload, deadline, limits);
  } finally {
    release(s);
  }
}

function execute(s: State, entry: string[], payload: unknown, deadline: number, limits: SandboxLimits): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const { memoryMb, maxOutputBytes } = limits;
    const signal = limits.finishOnceStarted ? undefined : limits.signal;
    const timeoutMs = Math.max(1, deadline - Date.now());
    // 堆太小时 Node 自己都启动不了
    const child = spawn(process.execPath, [`--max-old-space-size=${Math.max(32, memoryMb)}`, "--no-warnings", ...entry], {
      cwd: path.dirname(entry[entry.length - 1]),
      env: childEnv(),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    s.children.add(child);

    let killedFor: SandboxError | null = null;
    const kill = (reason: SandboxError) => {
      killedFor ??= reason;
      child.kill("SIGKILL");
    };
    const onAbort = () => kill(aborted());
    const timer = setTimeout(() => kill(new SandboxError("timeout", `执行超过 ${seconds(limits.timeoutMs)}，已强制结束`)), timeoutMs);
    signal?.addEventListener("abort", onAbort);

    let stdout: Buffer[] = [];
    let size = 0;
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxOutputBytes) stdout.push(chunk);
      else {
        stdout = [];
        kill(new SandboxError("output_limit", `输出超过上限 ${Math.round(maxOutputBytes / 1024)} KB`));
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_MAX);
    });
    // 子进程可能没读完就退出，原因由退出码给出
    for (const stream of child.stdio) stream?.on("error", () => {});

    let settled = false;
    const finish = (spawnError?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      s.children.delete(child);
      if (s.stopped) return;
      try {
        if (killedFor) throw killedFor;
        if (spawnError) throw new SandboxError("crashed", "无法启动执行进程", spawnError.message);
        resolve(readReply(child, Buffer.concat(stdout).toString("utf8"), stderr));
      } catch (e) {
        if (e instanceof SandboxError) e.started = child.pid !== undefined;
        reject(e);
      }
    };
    child.once("close", () => finish());
    child.once("error", (e) => {
      if (child.pid === undefined) finish(e);
    });
    child.stdin!.end(JSON.stringify({ payload: payload ?? null, timeoutMs, memoryMb }));
  });
}

/** 约定的输出：{ ok: true, value } 或 { ok: false, code, message } */
function readReply(child: ChildProcess, text: string, stderr: string): unknown {
  if (child.exitCode !== 0) {
    if (/heap out of memory|allocation failed|out of memory/i.test(stderr)) throw new SandboxError("memory", "内存超过上限", stderr);
    if (stderr.endsWith("time limit exceeded")) throw new SandboxError("timeout", "执行超过时间上限，已强制结束", stderr);
    throw new SandboxError("crashed", `执行进程异常退出（${child.signalCode ?? child.exitCode}）`, stderr);
  }
  let reply: { ok?: unknown; value?: unknown; code?: unknown; message?: unknown } | null = null;
  try {
    reply = JSON.parse(text);
  } catch {}
  if (reply?.ok === true) return reply.value ?? null;
  if (reply?.ok === false && typeof reply.message === "string") throw new SandboxError(REPLY_CODES.has(reply.code) ? (reply.code as SandboxErrorCode) : "failed", reply.message);
  throw new SandboxError("invalid_output", "执行进程的输出不是约定的 JSON", stderr);
}
