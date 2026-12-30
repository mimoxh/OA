/**
 * 假 orca 可执行文件：真跑 Bridge 脚本的测试用它代替 CLI。按参数前缀（可再按 --bot）返回登记好的结果，外壳与退出码照真实 CLI：
 * 成功 { ok: true, result, _meta }、退出码 0；失败 { ok: false, error: { code, message } }、退出码 1。没登记的命令返回空结果。
 * `orchestration send` 先过与真实 CLI（1.4.327 实测）相同的发件人与类型检查，再看登记的结果；每次调用的参数记进 calls()。
 */
import fs from "node:fs";
import path from "node:path";

export type FakeOrcaRoute = { prefix: string; bot?: string; result?: unknown; error?: { code: string; message: string } };

const FAKE_ORCA_BODY = `const fs = require("node:fs");
const args = process.argv.slice(2);
const joined = args.join(" ");
const bot = args.includes("--bot") ? args[args.indexOf("--bot") + 1] : undefined;
const table = JSON.parse(fs.readFileSync(process.env.OA_FAKE_ORCA_TABLE, "utf8"));
const bodyFile = args.includes("--body-file") ? args[args.indexOf("--body-file") + 1] : null;
fs.appendFileSync(process.env.OA_FAKE_ORCA_TABLE + ".log", JSON.stringify({ args, sessionEnv: process.env.ORCA_AGENT_SESSION_ID ?? null, body: bodyFile ? fs.readFileSync(bodyFile, "utf8") : null }) + "\\n");
const refusal = (() => {
  if (args[0] !== "orchestration" || !["send", "reply", "ask"].includes(args[1])) return null;
  const from = args.includes("--from") ? args[args.indexOf("--from") + 1] : null;
  const session = process.env.ORCA_AGENT_SESSION_ID;
  if (session && from && from !== "orca_session_id:" + session) return { code: "consumer_fenced", message: "--from " + from + " would act as a different caller." };
  if (!session && !from && !process.env.ORCA_TERMINAL_HANDLE) return { code: "no_active_sender_terminal", message: "No active sender terminal." };
  const type = args[args.indexOf("--type") + 1];
  if (!["status", "dispatch", "worker_done", "merge_ready", "escalation", "handoff", "decision_gate", "question"].includes(type)) return { code: "invalid_argument", message: "Invalid --type: " + type };
  return null;
})();
const route = refusal ? { error: refusal } : table.routes.find((r) => joined.startsWith(r.prefix) && (r.bot === undefined || r.bot === bot));
if (route && route.error) {
  process.stdout.write(JSON.stringify({ id: "local", ok: false, error: route.error, _meta: { runtimeId: null } }));
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ ok: true, result: route ? route.result : {}, _meta: { runtimeId: table.runtimeId } }));
}
`;

export class FakeOrcaCli {
  /** 传给 Bridge `--orca` 的路径 */
  readonly bin: string;
  /** Bridge 进程需要的环境变量；HOME 指向临时目录，脚本读不到开发机上真实的 ~/.orca */
  readonly env: Record<string, string>;
  private readonly table: string;

  constructor(private readonly dir: string) {
    this.table = path.join(dir, "orca-table.json");
    const base = { OA_FAKE_ORCA_TABLE: this.table, HOME: dir, USERPROFILE: dir };
    if (process.platform !== "win32") {
      this.bin = path.join(dir, "orca");
      fs.writeFileSync(this.bin, `#!/usr/bin/env node\n${FAKE_ORCA_BODY}`, { mode: 0o755 });
      this.env = base;
      return;
    }
    // Windows 上 execFile 不经 shell，只能执行真正的 .exe：把 node.exe 链接成 orca.exe，用 NODE_OPTIONS 预加载上面的逻辑。
    // 预加载文件也会进 Bridge 自己的 node 进程，所以只在进程名是 orca.exe 时生效。
    const preload = path.join(dir, "fake-orca.cjs");
    fs.writeFileSync(
      preload,
      `const nodePath = require("node:path");
if (nodePath.basename(process.execPath).toLowerCase() !== "orca.exe") return;
process.argv.splice(1, 1, __filename, nodePath.relative(process.cwd(), process.argv[1]));
${FAKE_ORCA_BODY}process.exit();
`,
    );
    this.bin = path.join(dir, "orca.exe");
    try {
      fs.linkSync(process.execPath, this.bin);
    } catch {
      fs.copyFileSync(process.execPath, this.bin);
    }
    const nodeOptions = [process.env.NODE_OPTIONS, `--require "${preload.replace(/\\/g, "/")}"`].filter(Boolean).join(" ");
    this.env = { ...base, NODE_OPTIONS: nodeOptions };
  }

  /** 到目前为止的全部调用：参数、子进程看到的 Orca 会话身份与 --body-file 的内容 */
  calls(): { args: string[]; sessionEnv: string | null; body: string | null }[] {
    const log = `${this.table}.log`;
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  }

  setRoutes(routes: readonly FakeOrcaRoute[], runtimeId = "runtime-fake-orca"): void {
    fs.writeFileSync(this.table, JSON.stringify({ routes, runtimeId }));
  }
}
