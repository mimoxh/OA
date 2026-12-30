/**
 * 在独立进程里真跑单文件 Bridge 脚本（--run-commands）：假 orca（发件人 / 类型检查与真实 CLI 一致）+ 本机假 OA。
 * 假 OA 只实现 Bridge 用得到的接口：认领、任务上下文、进度与回写。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { FakeOrcaCli, type FakeOrcaRoute } from "./fake-orca-cli";

const ROOT = path.resolve(__dirname, "../..");
export const BRIDGE_SCRIPT = path.join(ROOT, "scripts/orca/oa-orca-bridge.mjs");

export type Settled = { id: string; action: "complete" | "fail"; body: { result?: Record<string, unknown>; errorMessage?: string } & Record<string, unknown> };

export class FakeOa {
  readonly settled: Settled[] = [];
  readonly progress: Record<string, unknown>[] = [];
  /** 接下来多少次 complete 回写按 503 拒绝（模拟回执没送到 OA） */
  rejectCompletes = 0;
  private queue: unknown[] = [];
  private server!: Server;

  constructor(private readonly taskContext: Record<string, unknown>) {}

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const url = req.url ?? "";
      const done = /\/commands\/([^/]+)\/(complete|fail)$/.exec(url);
      let status = 200;
      let answer: unknown = { ok: true };
      if (url.endsWith("/commands/claim")) answer = { ok: true, commands: this.queue.splice(0) };
      else if (url.includes("/context")) answer = this.taskContext;
      else if (url.endsWith("/progress")) this.progress.push(body);
      else if (done && this.rejectCompletes > 0) {
        this.rejectCompletes--;
        status = 503;
        answer = { error: "暂时不可用" };
      } else if (done) this.settled.push({ id: done[1], action: done[2] as "complete", body });
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
  }
  get url() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  close() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
  offer(cmd: unknown) {
    this.queue.push(cmd);
  }
}

/** 插件后台进程的环境：没有任何 Orca 注入的身份 */
export const backgroundEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("ORCA_")));

/** 一台装了 Bridge 的机器：配置与状态文件放在自己的目录里，可以连续跑多次 --run-commands */
export class BridgeMachine {
  readonly cli: FakeOrcaCli;
  private readonly config: string;

  constructor(private readonly oa: FakeOa, dir: string, routes: readonly FakeOrcaRoute[]) {
    fs.mkdirSync(dir);
    this.cli = new FakeOrcaCli(dir);
    this.cli.setRoutes(routes);
    this.config = path.join(dir, "bridge.json");
    fs.writeFileSync(this.config, JSON.stringify({ url: oa.url, token: "test-token" }));
  }

  /** 认领并跑一条指令，返回到目前为止的发信与全部 orca 调用 */
  async run(cmd: Record<string, unknown> & { id: string }, env: Record<string, string | undefined> = backgroundEnv()) {
    this.oa.offer({ hostKind: "local", ...cmd });
    await promisify(execFile)(process.execPath, [BRIDGE_SCRIPT, "--run-commands", "--orca", this.cli.bin, "--config", this.config], {
      cwd: ROOT,
      env: { ...env, ...this.cli.env } as NodeJS.ProcessEnv,
      timeout: 60_000,
    });
    const calls = this.cli.calls();
    return { settled: this.oa.settled.find((s) => s.id === cmd.id), calls, sends: calls.filter((c) => c.args[0] === "orchestration" && c.args[1] === "send") };
  }
}

/** 单条指令跑一次并要求有回写 */
export async function runBridgeOnce(oa: FakeOa, dir: string, cmd: Record<string, unknown> & { id: string }, routes: readonly FakeOrcaRoute[], env?: Record<string, string | undefined>) {
  const res = await new BridgeMachine(oa, dir, routes).run(cmd, env);
  assert.ok(res.settled, `${cmd.id} 应有回写`);
  return { ...res, settled: res.settled };
}
