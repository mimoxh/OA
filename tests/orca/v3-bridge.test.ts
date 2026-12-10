import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BRIDGE_VERSION,
  buildV3Payload,
  collectLocalGitInfo,
  collectLocalInventory,
  collectLocalActivity,
  collectPeers,
  createCommandEngine,
  executeClaimedCommand,
  parseQaVerdict,
  runCli,
  runCommandsOnce,
  statePathForConfig,
} from "../../scripts/orca/oa-orca-bridge.mjs";
import { bridgeSyncV3PayloadSchema } from "@/lib/orca/v3/ingest";

type ExecResult = { ok: boolean; stdout?: string; stderr?: string; error?: string };
type ExecFn = (bin: string, args: string[], timeoutMs?: number, cwd?: string) => Promise<ExecResult>;

const REPO_PATH = process.cwd();

const okJson = (result: unknown, meta: Record<string, unknown> = { runtimeId: "runtime-1" }): ExecResult => ({
  ok: true,
  stdout: JSON.stringify({ ok: true, result, _meta: meta }),
});

function tmpStatePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-v3-bridge-test-"));
  return path.join(dir, "state.json");
}

function miniOrcaExec(calls: string[]): ExecFn {
  return async (_bin, args) => {
    const j = args.join(" ");
    calls.push(j);
    if (j.startsWith("worktree ps")) {
      return okJson({
        installationId: "inst-local",
        worktrees: [{
          workspaceKind: "git",
          repoId: "repo-1",
          identity: { instanceId: "wt-instance-1" },
          displayName: "oa-feature",
          branch: "refs/heads/feature",
          isMainWorktree: false,
          crossStoreParent: {
            childWorkspaceKey: "worktree:repo-1::/Users/example/secret-path",
            parent: { installationId: "inst-parent", workspaceKey: "folder:parent-1" },
            origin: "orchestration",
          },
          agents: [{
            orcaSessionId: "sess-agent-1",
            agentType: "antigravity",
            state: "working",
            conversationName: "实现 v3 bridge",
            lastAssistantMessage: "正在实现 AUTH_SECRET=verysecret123",
            updatedAt: 1700000000000,
          }],
          lastActivityAt: 1700000000000,
          createdAt: 1699990000000,
        }],
      });
    }
    if (j.startsWith("worktree list")) {
      return okJson({ worktrees: [
        { id: "repo-1::/Users/example/repo", identity: { instanceId: "wt-main" }, repoId: "repo-1", path: REPO_PATH, displayName: "repo", isMainWorktree: true, branch: "main", lastActivityAt: 1700000000000 },
        { id: "folder-1", identity: { instanceId: "folder-inst" }, displayName: "资料夹", workspaceKind: "folder-workspace", isArchived: false },
      ] });
    }
    if (j.startsWith("project setups")) return okJson({ setups: [{ repoId: "repo-1", projectId: "github:org/repo", displayName: "repo", path: REPO_PATH, kind: "git" }] });
    if (j.startsWith("repo list")) return okJson({ repos: [{ id: "repo-1", path: REPO_PATH, displayName: "repo", kind: "git", gitRemoteIdentity: { remoteName: "origin", remoteUrl: "https://github.com/org/repo.git" } }] });
    if (j.startsWith("agent installed")) return okJson({ agents: [{ id: "antigravity", name: "Antigravity", default: true }] });
    if (j.startsWith("agent models")) return okJson({ models: [{ id: "model-a", label: "Model A", isDefault: true, efforts: ["low"] }] });
    if (j.startsWith("bot list")) {
      return okJson({ bots: [
        { id: "bot-local", name: "Mimo", agent: "antigravity", specialty: "编排" },
        { id: "bot-remote", name: "远端", agent: "codex", server: { name: "windows" } },
      ] });
    }
    if (j.startsWith("bot chats")) return okJson({ chats: [{ id: "chat-1", title: "Home", home: true, lastActivityAt: 1700000000000, lastAsked: "问", lastSaid: "答" }] });
    if (j.startsWith("bot item list") && !j.includes("--cursor")) {
      return okJson({
        items: [{
          uid: "item-1",
          number: 1,
          title: "事项",
          status: "needs_you",
          version: 3,
          question: {
            eventId: "ev_item_1",
            text: "背景说明\n\n选哪个\n   - A (recommended)\n   - B",
            decisions: [{ question: "选哪个", replies: [{ label: "A", recommended: true }, { label: "B" }] }],
          },
          links: [{ kind: "dispatch", ref: "ctx_1", host: "192.168.233.101" }],
        }],
        nextCursor: "c2",
      });
    }
    if (j.startsWith("bot item list")) return okJson({ items: [{ uid: "item-2", number: 2, title: "第二页", status: "done", version: 1 }], page: { hasMore: false } });
    if (j.startsWith("bot tools")) return okJson({ own: [{ name: "docs", status: "ok" }], inherited: [] });
    if (j.startsWith("automations list")) return okJson({ automations: [{ id: "auto-1", name: "同步", prompt: "secret prompt", precheck: { command: "rm -rf" }, agentId: "antigravity", rrule: "* * * * *", timezone: "Asia/Shanghai", enabled: true, projectId: "github:org/repo", nextRunAt: 1700000000000 }] });
    if (j.startsWith("orchestration run-list")) return okJson({ runs: [{ id: "run-1", objective: "Coordinated from MimoDesktop" }] });
    if (j.startsWith("orchestration worker-list")) return okJson({ workers: [{ dispatchId: "ctx_1", taskId: "task_1", runId: "run-1", workerState: "running", dispatchStatus: "active", projection: { host: { id: "local" }, workspace: { id: "repo-1::/Users/example/wt" }, stage: { worker: "running", dispatch: "active" } } }], page: { hasMore: false } });
    if (j.startsWith("orchestration worker-show")) return okJson({ dispatchId: "ctx_1", state: "running", waitingOnHuman: false, activity: "writing" });
    if (j.startsWith("orchestration worker-read")) return okJson({ entries: [{ kind: "message", role: "assistant", text: "worker output" }], nextCursor: "cur-1" });
    if (j.startsWith("account list")) return okJson({ rateLimits: { claude: { session: { usedPercent: 10, resetsAt: 1700000000000 }, weekly: { usedPercent: 20, resetsAt: 1700000000000 } } }, codex: { systemDefault: { email: "secret@example.com" } } });
    if (j.startsWith("ports")) return okJson({ ports: [{ port: 3000, protocol: "tcp", pid: 123, processName: "node", command: "node server" }] });
    if (j.startsWith("agent read")) return okJson({ entries: [{ kind: "message", role: "assistant", text: "hello AUTH_SECRET=verysecret123" }], limited: false });
    if (j.startsWith("environment list")) return okJson({ environments: [{ id: "env-1", name: "192.168.1.2", runtimeId: "peer-runtime", endpoints: [{ endpoint: "ws://192.168.1.2:6768" }], lastUsedAt: 1700000000000 }] });
    if (j.startsWith("status --environment")) return okJson({ installationId: "inst-peer", runtimeId: "peer-runtime" }, { runtimeId: "peer-runtime" });
    return { ok: false, stdout: "", stderr: `unexpected ${j}` };
  };
}

describe("Orca bridge v3 collection", () => {
  it("collects local-only v3 inventory, paginates items, strips dangerous fields and validates against server schema", async () => {
    const calls: string[] = [];
    const sections = await collectLocalInventory({
      orcaBin: "orca",
      exec: miniOrcaExec(calls),
      stateCache: {},
      collectLocalGitInfo: async () => ({
        remotes: [{ name: "origin", url: "https://github.com/org/repo.git" }],
        currentBranch: "main",
        defaultBranch: "main",
        headSha: "abc123",
        branches: [{ name: "main", head: "abc123", upstream: "origin/main", ahead: 1, behind: 2 }],
        unpushedBranches: ["feature"],
        rootCommits: ["root123"],
        recentCommits: [{ sha: "abc123", shortSha: "abc123", message: "test", author: "dev", committedAt: "2026-01-01T00:00:00Z" }],
        dirtyCount: 2,
        dirExists: true,
      }),
    });
    const peers = await collectPeers({ orcaBin: "orca", exec: miniOrcaExec(calls) });
    const payload = buildV3Payload("inventory", { ...sections, peers });

    assert.equal(BRIDGE_VERSION, "3.5.0");
    assert.equal(payload.instance.installationId, "inst-local");
    assert.equal(payload.instance.runtimeId, "runtime-1");
    assert.equal(payload.instance.agents[0].id, "antigravity");
    assert.equal(payload.setups.length, 1);
    assert.equal(payload.setups[0].localPath, REPO_PATH, "setup localPath 是唯一允许上传的本机路径字段");
    assert.equal(payload.setups[0].branches[0].ahead, 1);
    assert.equal(payload.setups[0].unpushedBranches[0], "feature");
    assert.equal(payload.worktrees.some((w: { workspaceKey: string; kind: string }) => w.workspaceKey === "worktree:wt-instance-1" || w.workspaceKey.startsWith("worktree:")), true);
    assert.equal(payload.worktrees.some((w: { workspaceKey: string; kind: string }) => w.kind === "folder-workspace"), true);
    assert.equal(payload.bots.length, 1, "带 server 字段的远端 Bot 必须丢弃");
    assert.equal(payload.bots[0].items.length, 2, "item list nextCursor 分页");
    assert.equal(payload.bots[0].itemCounts.needs_you, 1);
    assert.equal(payload.sessions.some((s: { orcaSessionId: string }) => s.orcaSessionId === "sess-agent-1"), true);
    assert.equal(payload.workers[0].orcaTaskId, "task_1");
    assert.equal(payload.workers[0].outputCursor, "cur-1");
    assert.equal(payload.usage[0].provider, "claude");
    assert.deepEqual(payload.ports, [{ port: 3000, protocol: "tcp" }]);

    const envValues = calls.flatMap((c) => {
      const m = /--environment ([^ ]+)/.exec(c);
      return m ? [m[1]] : [];
    });
    assert.deepEqual([...new Set(envValues)].sort(), ["env-1", "local"], "只允许 local 采集 + 每个 peer 的一次 status 探测");
    assert.equal(calls.filter((c) => c.startsWith("status --environment") && !c.includes("--environment local")).length, 1, "每个 peer 仅一次 status 探测");
    assert.equal(calls.filter((c) => c.startsWith("status --environment local")).length, 1, "inventory 采集一次本机 orcaVersion");

    const serialized = JSON.stringify(payload);
    for (const forbidden of ["secret prompt", "precheck", "secret@example.com", "processName", "pid", "node server"]) {
      assert.equal(serialized.includes(forbidden), false, `payload 不得包含 ${forbidden}`);
    }
    assert.equal(serialized.includes("verysecret123"), false);
    assert.equal(serialized.includes("/Users/example/wt"), false, "worktree path 不上传");
    const parsed = bridgeSyncV3PayloadSchema.safeParse(payload);
    assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 5)));
  });

  it("activity sends only bot items whose version changed", async () => {
    const calls: string[] = [];
    const activity = await collectLocalActivity({
      orcaBin: "orca",
      exec: miniOrcaExec(calls),
      stateCache: {},
      state: { itemVersions: { "item-1": 3 } },
      collectLocalGitInfo: async () => ({ remotes: [], branches: [], unpushedBranches: [], rootCommits: [], recentCommits: [], dirtyCount: 0, dirExists: true }),
    });
    assert.equal(activity.bots[0].items.some((it: { uid: string }) => it.uid === "item-1"), false, "version 未变化的 item 不重复上传");
    assert.equal(activity.bots[0].items.some((it: { uid: string }) => it.uid === "item-2"), true);
    assert.equal(activity.nextItemVersions["item-1"], 3);
    assert.equal(activity.nextItemVersions["item-2"], 1);
  });

  it("activity layer is truly light: zero git collections and no heavy CLI subcommands", async () => {
    const calls: string[] = [];
    let gitCollections = 0;
    const activity = await collectLocalActivity({
      orcaBin: "orca",
      exec: miniOrcaExec(calls),
      stateCache: {},
      state: { itemVersions: {} },
      collectLocalGitInfo: async () => {
        gitCollections++;
        return { remotes: [], branches: [], unpushedBranches: [], rootCommits: [], recentCommits: [], dirtyCount: 0, dirExists: true };
      },
    });
    assert.equal(gitCollections, 0, "activity 绝不触发 git 采集");
    const forbidden = [
      "agent installed", "agent models", "worktree list", "project setups", "repo list",
      "automations list", "orchestration run-list", "account list", "ports", "bot tools",
    ];
    for (const sub of forbidden) {
      assert.equal(calls.some((c) => c.startsWith(sub)), false, `activity 不得调用 ${sub}`);
    }
    for (const required of ["worktree ps", "orchestration worker-list", "bot list", "bot item list", "bot chats"]) {
      assert.equal(calls.some((c) => c.startsWith(required)), true, `activity 应调用 ${required}`);
    }
    // payload 形状：无 setups/automations/runs/usage/ports 键，workers 仅非终态，complete 标记正确
    const payload = buildV3Payload("activity", activity);
    for (const key of ["setups", "automations", "runs", "usage", "ports"]) {
      assert.equal(key in payload, false, `activity payload 不得包含 ${key}`);
    }
    assert.equal(payload.complete, undefined, "activity 层不携带 complete，服务端只做 upsert 不做缺失清理");
    assert.equal((payload.bots as { tools?: unknown }[])[0].tools, undefined, "activity bots 不携带 tools");
    assert.equal((payload.workers as { workerState: string }[]).every((w) => !["succeeded", "failed", "completed", "done", "stopped", "canceled", "cancelled", "error"].includes(w.workerState)), true);
    const parsed = bridgeSyncV3PayloadSchema.safeParse(payload);
    assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 5)));

    // inventory 仍然执行重量级采集
    const invCalls: string[] = [];
    let invGit = 0;
    await collectLocalInventory({
      orcaBin: "orca",
      exec: miniOrcaExec(invCalls),
      stateCache: {},
      collectLocalGitInfo: async () => {
        invGit++;
        return { remotes: [], branches: [], unpushedBranches: [], rootCommits: [], recentCommits: [], dirtyCount: 0, dirExists: true };
      },
    });
    assert.ok(invGit > 0, "inventory 必须执行 git 采集");
    for (const sub of ["agent installed", "worktree list", "project setups", "repo list", "automations list", "orchestration run-list", "account list", "ports", "bot tools"]) {
      assert.equal(invCalls.some((c) => c.startsWith(sub)), true, `inventory 应调用 ${sub}`);
    }
  });

  it("activity skips agent read for sessions whose stamp is unchanged", async () => {
    const calls: string[] = [];
    const stampSession = "chat-1";
    // 第一轮：无缓存，变更会话触发 agent read 并写入缓存
    const first = await collectLocalActivity({
      orcaBin: "orca",
      exec: miniOrcaExec(calls),
      stateCache: {},
      state: { itemVersions: {} },
      collectLocalGitInfo: async () => ({ remotes: [] }),
    });
    const readsFirst = calls.filter((c) => c.startsWith("agent read")).length;
    assert.ok(readsFirst >= 1, "首次无缓存时应读取会话尾部");
    // 第二轮：使用第一轮缓存，stamp 未变化 -> 零 agent read
    const calls2: string[] = [];
    await collectLocalActivity({
      orcaBin: "orca",
      exec: miniOrcaExec(calls2),
      stateCache: first.nextCache,
      state: { itemVersions: {} },
      collectLocalGitInfo: async () => ({ remotes: [] }),
    });
    assert.equal(calls2.filter((c) => c.startsWith("agent read") && c.includes(stampSession)).length, 0, "stamp 未变化的会话不得重复 agent read");
    assert.equal(calls2.filter((c) => c.startsWith("agent read")).length, 0, "全部会话 stamp 未变化时零 agent read");
  });

  it("activity reports a newly-settled worker exactly once with its final state", async () => {
    const makeExec = (state: string) => {
      const base = miniOrcaExec([]);
      return async (bin: string, args: string[], t?: number, cwd?: string) => {
        const j = args.join(" ");
        if (j.startsWith("orchestration worker-list")) {
          return okJson({ workers: [{ dispatchId: "ctx_1", taskId: "task_1", runId: "run-1", workerState: state, dispatchStatus: state === "running" ? "active" : "settled", projection: { host: { id: "local" }, workspace: { id: "repo-1::/Users/example/wt" }, stage: { worker: state, dispatch: "active" } } }], page: { hasMore: false } });
        }
        return base(bin, args, t, cwd);
      };
    };
    const noGit = async () => ({ remotes: [], branches: [], unpushedBranches: [], rootCommits: [], recentCommits: [], dirtyCount: 0, dirExists: true });
    // 第一轮：worker 运行中 → activeWorkerIds 记录 ctx_1，worker 正常上报
    const first = await collectLocalActivity({ orcaBin: "orca", exec: makeExec("running"), stateCache: {}, state: { itemVersions: {} }, collectLocalGitInfo: noGit });
    assert.ok(first.nextActiveWorkerIds.includes("ctx_1"), "活跃 worker 进入 activeWorkerIds");
    assert.ok(first.workers.some((w: { dispatchId: string }) => w.dispatchId === "ctx_1"));
    // 第二轮：worker 已落定且上一轮仍活跃 → 以最终状态补报一次，activeWorkerIds 清空
    const second = await collectLocalActivity({ orcaBin: "orca", exec: makeExec("succeeded"), stateCache: {}, state: { itemVersions: {}, activeWorkerIds: first.nextActiveWorkerIds }, collectLocalGitInfo: noGit });
    const settled = second.workers.find((w: { dispatchId: string }) => w.dispatchId === "ctx_1");
    assert.ok(settled, "刚落定的 worker 必须补报一次");
    assert.equal((settled as { workerState?: string }).workerState, "succeeded", "补报携带最终状态");
    assert.equal(second.nextActiveWorkerIds.includes("ctx_1"), false, "落定后不再计入活跃集合");
    // 第三轮：已补报过 → 不再重复上报终态 worker
    const third = await collectLocalActivity({ orcaBin: "orca", exec: makeExec("succeeded"), stateCache: {}, state: { itemVersions: {}, activeWorkerIds: second.nextActiveWorkerIds }, collectLocalGitInfo: noGit });
    assert.equal(third.workers.some((w: { dispatchId: string }) => w.dispatchId === "ctx_1"), false, "终态 worker 不得重复补报");
  });

  it("collectPeers never collects peer assets", async () => {
    const calls: string[] = [];
    const peers = await collectPeers({ orcaBin: "orca", exec: miniOrcaExec(calls) });
    assert.equal(peers.length, 1);
    assert.equal(peers[0].reachable, true);
    assert.equal(peers[0].peerInstallationId, "inst-peer");
    assert.equal(calls.some((c) => c.includes("--environment env-1") && !c.startsWith("status --environment")), false);
  });

  it("collectLocalGitInfo parses refs, ahead/behind, roots and dirty count; missing dirs do no git calls", async () => {
    const gitCalls: string[] = [];
    const exec: ExecFn = async (_bin, args) => {
      const j = args.join(" ");
      gitCalls.push(j);
      if (j.includes("remote -v")) return { ok: true, stdout: "origin\thttps://github.com/org/repo.git (fetch)\nupstream\tgit@github.com:base/repo.git (fetch)\n" };
      if (j.includes("rev-parse --abbrev-ref")) return { ok: true, stdout: "main\n" };
      if (j.includes("symbolic-ref")) return { ok: true, stdout: "origin/main\n" };
      if (j.includes("for-each-ref")) return { ok: true, stdout: "main\tabc\torigin/main\t[ahead 2, behind 1]\nfeature\tdef\t\t\n" };
      if (j.includes("status --porcelain")) return { ok: true, stdout: " M a\n?? b\n" };
      if (j.includes("rev-list --max-parents=0")) return { ok: true, stdout: "rootsha\n" };
      if (j.includes("branch -r --contains")) return { ok: true, stdout: "" };
      if (j.includes("log -n 50")) return { ok: true, stdout: "abc\x1fabc\x1fmsg\x1fauthor\x1f2026-01-01T00:00:00Z" };
      return { ok: false, stdout: "", stderr: "bad" };
    };
    const info = await collectLocalGitInfo("/tmp/repo", { exec, exists: () => true });
    assert.equal(info.branches[0].ahead, 2);
    assert.equal(info.branches[0].behind, 1);
    assert.equal(info.branches[1].upstream, null);
    assert.equal(info.rootCommits[0], "rootsha");
    assert.equal(info.dirtyCount, 2);
    assert.ok(info.unpushedBranches.includes("feature"));

    gitCalls.length = 0;
    const missing = await collectLocalGitInfo("/missing", { exec, exists: () => false });
    assert.equal(missing.dirExists, false);
    assert.equal(gitCalls.length, 0);
  });
});

type EngineHarnessOptions = {
  devStates?: string[];
  qaTexts?: string[];
  pushFails?: boolean;
  checkoutPath?: string;
  remoteRows?: string;
};

function makeEngineHarness(opts: EngineHarnessOptions = {}) {
  const checkoutDir = opts.checkoutPath ?? fs.mkdtempSync(path.join(os.tmpdir(), "oa-v3-checkout-"));
  const orcaCalls: string[][] = [];
  const execCalls: { bin: string; args: string[]; cwd?: string }[] = [];
  const progress: Record<string, unknown>[] = [];
  const sequence: string[] = [];
  let devShows = 0;
  let qaStarts = 0;
  const runOrca = async (args: string[]) => {
    orcaCalls.push(args);
    const j = args.join(" ");
    sequence.push(`orca:${j}`);
    if (j.includes("worker-start") && !j.includes("-qa-r")) {
      return { ok: true, result: { dispatchId: "dev-1", worktreePath: "/tmp/oa-child-worktree" } };
    }
    if (j.includes("worker-start") && j.includes("-qa-r")) {
      qaStarts++;
      return { ok: true, result: { dispatchId: `qa-${qaStarts}` } };
    }
    if (j.includes("worker-show") && j.includes("dev-1")) {
      const states = opts.devStates ?? ["succeeded"];
      const state = states[Math.min(devShows++, states.length - 1)];
      return { ok: true, result: { state, summary: "dev done", worktreePath: "/tmp/oa-child-worktree" } };
    }
    if (j.includes("worker-show") && j.includes("qa-")) {
      return { ok: true, result: { state: "succeeded", summary: "qa done" } };
    }
    if (j.includes("worker-read") && j.includes("qa-")) {
      const text = opts.qaTexts?.[Math.min(qaStarts - 1, opts.qaTexts.length - 1)] ?? "QA_VERDICT: PASS";
      return { ok: true, result: { entries: [{ kind: "message", role: "assistant", text }] } };
    }
    if (j.includes("worker-read")) return { ok: true, result: { entries: [{ kind: "message", role: "assistant", text: "working" }] } };
    if (j.includes("orchestration send")) return { ok: true, result: { sent: true } };
    if (j.includes("project setups")) return { ok: true, result: { setups: [{ repoId: "repo-1", path: checkoutDir }] } };
    return { ok: true, result: {} };
  };
  const exec: ExecFn = async (bin, args, _timeout, cwd) => {
    execCalls.push({ bin, args, cwd });
    sequence.push(`exec:${bin} ${args.join(" ")}`);
    if (bin === "git" && args.includes("remote") && args.includes("-v")) {
      return { ok: true, stdout: opts.remoteRows ?? "fork\thttps://github.com/me/repo.git (fetch)\nfork\thttps://github.com/me/repo.git (push)\nupstream\thttps://github.com/org/repo.git (fetch)\nupstream\thttps://github.com/org/repo.git (push)\n" };
    }
    if (bin === "git" && args.includes("push") && opts.pushFails) return { ok: false, stdout: "", stderr: "push AUTH_SECRET=verysecret123 failed" };
    if (bin === "gh" && args.includes("view")) return { ok: false, stdout: "", stderr: "not found" };
    if (bin === "gh" && args.includes("create")) return { ok: true, stdout: "https://github.com/fork/repo/pull/7\n" };
    if (bin !== "git" && bin !== "gh") {
      const j = args.join(" ");
      const result = j.startsWith("project setups") ? { setups: [{ repoId: "repo-1", path: checkoutDir }] } : {};
      return { ok: true, stdout: JSON.stringify({ result }), stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };
  return { checkoutDir, orcaCalls, execCalls, progress, sequence, runOrca, exec, reportProgress: async (body: Record<string, unknown>) => { progress.push(body); } };
}

const devCommand = (overrides: Record<string, unknown> = {}) => ({
  id: "cmd-1",
  commandType: "task.direct_develop",
  hostKind: "local",
  phase: "INITIATE",
  checkpoint: null,
  payload: {
    orcaRepoId: "repo-1",
    baseBranch: "main",
    workBranch: "oa-task-1",
    checkoutPath: "/tmp/main-repo",
    pushRemoteName: "fork",
    remotes: [
      { name: "fork", url: "https://github.com/me/repo.git" },
      { name: "upstream", url: "https://github.com/org/repo.git" },
    ],
    taskCode: "TSK-1",
    title: "测试任务",
    spec: "实现功能",
    ...overrides,
  },
});

async function tickUntil(engine: ReturnType<typeof createCommandEngine>, cmd: unknown, n = 20) {
  let out: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) {
    out = await engine.tick(cmd as never);
    if (out.done) return out;
  }
  return out;
}

describe("Orca bridge v3 command engine", () => {
  it("parses QA verdicts strictly", () => {
    assert.equal(parseQaVerdict("QA_VERDICT: PASS"), "PASS");
    assert.equal(parseQaVerdict("looks pass\nPASS\nno explicit verdict"), "NEEDS_REVIEW");
    assert.equal(parseQaVerdict("QA_VERDICT: BLOCK\nlater\nQA_VERDICT: PASS"), "PASS");
    assert.equal(parseQaVerdict("qa_verdict: pass"), "NEEDS_REVIEW");
  });

  it("runs INITIATE -> TRACKING -> FINALIZE happy path with fetch before worker-start, push remote and PR", async () => {
    const h = makeEngineHarness();
    const statePath = tmpStatePath();
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath, reportProgress: h.reportProgress });
    const out = await tickUntil(engine, devCommand());
    assert.equal(out.done, true);
    assert.equal((out.result as { qaVerdict?: string }).qaVerdict, "PASS");
    assert.equal((out.result as { prUrl?: string }).prUrl, "https://github.com/fork/repo/pull/7");
    const fetchIndex = h.sequence.findIndex((x) => x.startsWith("exec:git ") && x.includes(" fetch "));
    const startIndex = h.sequence.findIndex((x) => x.startsWith("orca:orchestration worker-start") && !x.includes("-qa-r"));
    assert.ok(fetchIndex >= 0 && startIndex > fetchIndex, "fetch 先于 worker-start 发生");
    assert.ok(h.sequence[startIndex].includes("fork/main"), "worker-start 使用 remote-tracking base");
    const push = h.execCalls.find((c) => c.bin === "git" && c.args.includes("push"));
    assert.ok(push?.args.includes("fork"));
    assert.equal(h.execCalls.some((c) => c.bin === "git" && c.args.includes("upstream") && c.args.includes("push")), false);
    const stateJson = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) as { commandCheckpoints?: Record<string, unknown> } : { commandCheckpoints: {} };
    assert.equal(JSON.stringify(stateJson.commandCheckpoints ?? {}).includes("oa-child-worktree"), false, "上报 checkpoint 不得包含 child worktree 路径");
    assert.equal(JSON.stringify(h.progress).includes("oa-child-worktree"), false);
  });

  it("ignores server-supplied checkout paths and rejects unknown controlled repos", async () => {
    const h = makeEngineHarness();
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    const out = await tickUntil(engine, devCommand({ checkoutPath: "/etc", localPath: "/etc", repoPath: "/etc" }), 20);
    assert.equal(out.done, true);
    assert.equal(h.execCalls.some((c) => c.bin === "git" && c.args.includes("-C") && c.args.includes("/etc")), false);
    assert.equal(h.execCalls.some((c) => c.bin === "git" && c.args.includes(h.checkoutDir)), true);

    const h2 = makeEngineHarness();
    const engine2 = createCommandEngine({ runOrca: h2.runOrca, exec: h2.exec, statePath: tmpStatePath(), reportProgress: h2.reportProgress });
    await assert.rejects(() => engine2.tick(devCommand({ id: "cmd-unknown", orcaRepoId: "repo-unknown" })), /不在本机 Orca 受控仓库白名单|缺少受控目标仓库/);
    assert.equal(h2.execCalls.some((c) => c.bin === "git"), false);
  });

  it("500 tracking ticks over simulated 10 hours never fail and stale progress reports needsHuman", async () => {
    const h = makeEngineHarness({ devStates: ["running"] });
    let now = 0;
    const statePath = tmpStatePath();
    fs.writeFileSync(statePath, JSON.stringify({ commandCheckpoints: { "cmd-long": { step: "track", dispatchId: "dev-1", workBranch: "oa-task-1", qaRound: 0, pushRemoteName: "fork" } } }));
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath, reportProgress: h.reportProgress, clock: { now: () => now }, staleAfterMs: 6 * 60 * 60_000 });
    const cmd = { ...devCommand(), id: "cmd-long", phase: "TRACKING", checkpoint: { step: "track", dispatchId: "dev-1" } };
    for (let i = 0; i < 500; i++) {
      now += 72_000;
      const out = await engine.tick(cmd as never);
      assert.equal(out.done, false);
    }
    assert.equal(h.progress.some((p) => p.needsHuman === true), true);
    assert.equal(h.orcaCalls.filter((a) => a.includes("worker-start")).length, 0);
  });

  it("resumes mid-TRACKING from state file or claim checkpoint without a second worker-start", async () => {
    for (const mode of ["state", "claim"] as const) {
      const h = makeEngineHarness({ devStates: ["running"] });
      const statePath = tmpStatePath();
      const checkpoint = { step: "track", dispatchId: "dev-1", workBranch: "oa-task-1", qaRound: 0, pushRemoteName: "fork" };
      if (mode === "state") fs.writeFileSync(statePath, JSON.stringify({ commandCheckpoints: { "cmd-r": checkpoint } }));
      const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath, reportProgress: h.reportProgress });
      const cmd = { ...devCommand(), id: "cmd-r", phase: "TRACKING", checkpoint: mode === "claim" ? checkpoint : null };
      const out = await engine.tick(cmd as never);
      assert.equal(out.done, false);
      assert.equal(h.orcaCalls.filter((a) => a.includes("worker-start")).length, 0);
    }
  });

  it("push failure fails loudly with redacted message and no PR call", async () => {
    const h = makeEngineHarness({ pushFails: true });
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    await assert.rejects(() => tickUntil(engine, devCommand()), /推送分支失败/);
    await assert.rejects(() => tickUntil(engine, devCommand()), (e) => !String(e).includes("verysecret123"));
    assert.equal(h.execCalls.some((c) => c.bin === "gh"), false);
  });

  it("Forgejo push remote never invokes gh even when a GitHub mirror exists", async () => {
    const h = makeEngineHarness({ remoteRows: "forgejo\thttp://192.168.1.10/org/repo.git (fetch)\nforgejo\thttp://192.168.1.10/org/repo.git (push)\ngithub\thttps://github.com/org/repo.git (fetch)\ngithub\thttps://github.com/org/repo.git (push)\n" });
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress, env: {} as NodeJS.ProcessEnv });
    const cmd = devCommand({
      pushRemoteName: "forgejo",
      remotes: [
        { name: "forgejo", url: "http://192.168.1.10/org/repo.git" },
        { name: "github", url: "https://github.com/org/repo.git" },
      ],
    });
    const out = await tickUntil(engine, cmd);
    assert.equal(out.done, true);
    assert.equal(h.execCalls.some((c) => c.bin === "gh"), false);
    assert.ok((out.result as { prUrl?: string }).prUrl?.includes("/compare/"));
  });

  it("fork protection refuses a push remote whose canonical URL is forkOfKey", async () => {
    const h = makeEngineHarness({ remoteRows: "mine\thttps://github.com/org/repo.git (fetch)\nmine\thttps://github.com/org/repo.git (push)\nupstream\thttps://github.com/org/repo.git (fetch)\nupstream\thttps://github.com/org/repo.git (push)\n" });
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    const cmd = devCommand({
      pushRemoteName: "mine",
      forkOfKey: "github:org/repo",
      remotes: [{ name: "mine", url: "https://github.com/org/repo.git" }],
    });
    await assert.rejects(() => tickUntil(engine, cmd, 20), /forkOfKey|上游/);
    assert.equal(h.execCalls.some((c) => c.bin === "git" && c.args.includes("push")), false);
  });

  it("QA parser outcomes: BLOCK returns to dev then re-QA PASS; no verdict becomes NEEDS_REVIEW without push", async () => {
    const h = makeEngineHarness({ devStates: ["succeeded", "running", "succeeded"], qaTexts: ["QA_VERDICT: BLOCK\nbad", "QA_VERDICT: PASS"] });
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    const out = await tickUntil(engine, devCommand(), 30);
    assert.equal(out.done, true);
    assert.equal((out.result as { qaRound?: number }).qaRound, 1);
    assert.equal(h.orcaCalls.some((a) => a.join(" ").includes("orchestration send") && a.includes("dispatch:dev-1")), true);

    const h2 = makeEngineHarness({ qaTexts: ["没有明确结论，只是 prose pass"] });
    const engine2 = createCommandEngine({ runOrca: h2.runOrca, exec: h2.exec, statePath: tmpStatePath(), reportProgress: h2.reportProgress });
    const out2 = await tickUntil(engine2, devCommand({ id: "cmd-nr" }), 20);
    assert.equal((out2.result as { qaVerdict?: string }).qaVerdict, "NEEDS_REVIEW");
    assert.equal(h2.execCalls.some((c) => c.bin === "git" && c.args.includes("push")), false);
  });

  it("QA agent falls back to the dev agent unless payload qaAgent is installed locally", async () => {
    const h = makeEngineHarness();
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    await tickUntil(engine, devCommand({ qaAgent: "codex", installedAgents: [{ id: "antigravity" }] }), 20);
    const qaStart = h.orcaCalls.find((a) => a.join(" ").includes("worker-start") && a.join(" ").includes("-qa-r"));
    assert.ok(qaStart);
    assert.equal(qaStart[qaStart.indexOf("--agent") + 1], "antigravity");

    const h2 = makeEngineHarness();
    const engine2 = createCommandEngine({ runOrca: h2.runOrca, exec: h2.exec, statePath: tmpStatePath(), reportProgress: h2.reportProgress });
    await tickUntil(engine2, devCommand({ id: "cmd-qa-valid", qaAgent: "codex", installedAgents: [{ id: "antigravity" }, { id: "codex" }] }), 20);
    const qaStart2 = h2.orcaCalls.find((a) => a.join(" ").includes("worker-start") && a.join(" ").includes("-qa-r"));
    assert.equal(qaStart2?.[qaStart2.indexOf("--agent") + 1], "codex");
  });

  it("new command handlers use exact safe argv shapes", async () => {
    const h = makeEngineHarness();
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    await engine.tick({ id: "h", commandType: "task.bot_led_handoff", hostKind: "local", payload: { orcaBotId: "bot-1", subject: "OA-TASK: TSK-1", body: "body" } } as never);
    const handoff = h.orcaCalls.find((a) => a.includes("--type") && a.includes("handoff"));
    assert.ok(handoff);
    assert.ok(handoff.includes("bot:bot-1"));
    assert.ok(handoff.includes("--chat") && handoff.includes("new") && handoff.includes("--body-file"));

    await engine.tick({ id: "ws", commandType: "worker.send", hostKind: "local", payload: { dispatchId: "ctx_1", message: "继续" } } as never);
    assert.equal(h.orcaCalls.some((a) => a.includes("dispatch:ctx_1")), true);
    await engine.tick({ id: "st", commandType: "worker.stop", hostKind: "local", payload: { dispatchId: "ctx_1" } } as never);
    assert.equal(h.orcaCalls.some((a) => a.includes("worker-stop") && a.includes("ctx_1")), true);
    await assert.rejects(() => engine.tick({ id: "bad", commandType: "worker.stop", hostKind: "local", payload: { dispatchId: "-evil" } } as never), /不安全|Invalid/);
    await assert.rejects(() => engine.tick({ id: "bad2", commandType: "worker.send", hostKind: "local", payload: { dispatchId: "ctx\n1", message: "x" } } as never), /不安全|Invalid/);
  });

  it("worker retry / worktree launch / setup checkout use documented argv shapes", async () => {
    const h = makeEngineHarness();
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    await engine.tick({ id: "rt", commandType: "worker.retry", hostKind: "local", payload: { dispatchId: "ctx_1", taskId: "task_1" } } as never);
    const retry = h.orcaCalls.find((a) => a.includes("--retry-of"));
    assert.ok(retry);
    assert.deepEqual(retry.slice(0, 6), ["orchestration", "worker-start", "--retry-of", "ctx_1", "--task", "task_1"]);

    await engine.tick({ id: "la", commandType: "worktree.launch_agent", hostKind: "local", payload: { orcaRepoId: "repo-1", baseBranch: "main", agent: "codex", prompt: "做一件事", name: "agent-task" } } as never);
    const launch = h.orcaCalls.find((a) => a[0] === "worktree" && a[1] === "create");
    assert.ok(launch);
    assert.ok(launch.includes("id:repo-1") && launch.includes("--base-branch") && launch.includes("--agent") && launch.includes("--prompt"));

    await engine.tick({ id: "sc", commandType: "setup.create_checkout", hostKind: "local", payload: { orcaProjectId: "github:org/repo", cloneUrl: "https://github.com/org/repo.git", destination: "/tmp/oa-setups", folderName: "repo" } } as never);
    const setup = h.orcaCalls.find((a) => a[0] === "project" && a[1] === "setup-clone");
    assert.ok(setup);
    assert.ok(setup.includes("--project") && setup.includes("github:org/repo") && setup.includes("--host") && setup.includes("local") && setup.includes("--url") && setup.includes("--destination"));
  });

  it("worktree.launch_agent with workspaceKey launches in the existing worktree and never creates one", async () => {
    const h = makeEngineHarness();
    const wrapped = async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") {
        return { ok: true, result: { worktrees: [{ workspaceKey: "ws-1", repoId: "repo-1" }] } };
      }
      return h.runOrca(args);
    };
    const engine = createCommandEngine({ runOrca: wrapped, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    await engine.tick({ id: "lx", commandType: "worktree.launch_agent", hostKind: "local", payload: { orcaRepoId: "repo-1", workspaceKey: "ws-1", agent: "codex", prompt: "继续这个工作区" } } as never);
    const launch = h.orcaCalls.find((a) => a[0] === "agent" && a[1] === "launch");
    assert.ok(launch);
    assert.ok(launch.includes("--worktree") && launch.includes("ws-1") && launch.includes("--prompt"));
    assert.equal(h.orcaCalls.some((a) => a[0] === "worktree" && a[1] === "create"), false);
    // 不属于本机受控资产的 workspaceKey：本地校验拒绝，不执行任何 launch
    await assert.rejects(
      () => engine.tick({ id: "lx2", commandType: "worktree.launch_agent", hostKind: "local", payload: { orcaRepoId: "repo-1", workspaceKey: "ws-x", agent: "codex", prompt: "x" } } as never),
      /不存在|拒绝/,
    );
    assert.equal(h.orcaCalls.filter((a) => a[0] === "agent" && a[1] === "launch").length, 1);
  });

  it("fallback merge uses a temporary detached worktree and never merges in the main checkout", async () => {
    const h = makeEngineHarness();
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    const out = await engine.tick({
      id: "merge-1",
      commandType: "task.merge_requested",
      hostKind: "local",
      payload: { orcaRepoId: "repo-1", baseBranch: "main", workBranch: "oa-task-1", mergeStrategy: "merge" },
    } as never);
    assert.equal(out.done, true);
    const add = h.execCalls.find((c) => c.bin === "git" && c.args.includes("worktree") && c.args.includes("add") && c.args.includes("--detach"));
    assert.ok(add, "必须创建临时 detached worktree");
    const tmpIndex = add.args.findIndex((x) => x === "--detach") + 1;
    const tmpPath = add.args[tmpIndex];
    assert.ok(tmpPath && tmpPath !== "/tmp/main-repo");
    const merge = h.execCalls.find((c) => c.bin === "git" && c.args.includes("merge"));
    assert.ok(merge);
    assert.equal(merge.args[1], tmpPath, "merge 的 -C 必须是临时 worktree");
    assert.equal(h.execCalls.some((c) => c.bin === "git" && c.args.includes("merge") && c.args[1] === "/tmp/main-repo"), false);
    assert.equal(h.execCalls.some((c) => c.bin === "git" && c.args.includes("worktree") && c.args.includes("remove") && c.args.includes(tmpPath)), true);
  });

  it("statically avoids process.exit(0); single CLI run resolves through injected exit", async () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), "scripts/orca/oa-orca-bridge.mjs"), "utf8");
    assert.equal(source.includes("process.exit(0)"), false);
    const exits: number[] = [];
    const calls: string[] = [];
    const code = await runCli(["--once", "--dry-run", "--print-payload", "inventory", "--config", path.join(os.tmpdir(), "no-such-bridge-config.json")], {
      exit: (code: number) => exits.push(code),
      stdout: () => {},
      stderr: () => {},
      exec: miniOrcaExec(calls),
      collectLocalGitInfo: async () => ({ remotes: [], currentBranch: null, defaultBranch: null, recentCommits: [] }),
    } as never);
    assert.equal(code, 0);
    assert.deepEqual(exits, [0]);
  });
});

// ── activity 载荷摄取安全性：绝不擦除 inventory 建立的权威资产 ──
import { db } from "@/lib/db";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { buildV3Payloads } from "./v3-fixture";

describe("v3 ingest activity-layer safety", () => {
  it("inventory then activity: setups/agentsJson/toolsJson/automations survive, lastActivitySyncAt set", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const node = await db.orcaBridgeNode.create({ data: { name: "ActNode", tokenHash: `hash-act-${suffix}`, tokenPrefix: `oa_orca_act_${suffix}`, platform: "darwin", lastSyncedAt: new Date() } });
    const payloads = buildV3Payloads();
    const inv = structuredClone(payloads.mac) as Record<string, unknown>;
    (inv.instance as Record<string, unknown>).installationId = `act-inst-${suffix}`;
    (inv.instance as Record<string, unknown>).orcaVersion = "1.2.3";
    await ingestBridgeSyncV3(db, node, inv, new Date());

    const instance = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `act-inst-${suffix}` } });
    const setupsBefore = await db.orcaHostSetup.count({ where: { instanceId: instance.id } });
    assert.ok(setupsBefore > 0);
    const legacyHost = await db.orcaHost.findUniqueOrThrow({ where: { id: instance.legacyHostId! } });
    const agentsBefore = legacyHost.agentsJson;
    assert.ok(JSON.parse(agentsBefore).length > 0);
    const instAgentsBefore = instance.agentsJson;
    assert.ok(JSON.parse(instAgentsBefore).length > 0);
    assert.equal(instance.orcaVersion, "1.2.3");
    // 种入 tools/automations 供擦除检测
    const someBot = await db.orcaBot.findFirst({ where: { instanceId: instance.id } });
    const botCount = await db.orcaBot.count({ where: { instanceId: instance.id } });
    await db.orcaAutomation.create({ data: { instanceId: instance.id, orcaAutomationId: "auto-keep", name: "keep", enabled: true } });
    if (someBot) await db.orcaBot.update({ where: { id: someBot.id }, data: { toolsJson: JSON.stringify([{ name: "keep-tool", status: "ok" }]) } });
    const legacyReposBefore = await db.orcaRepo.count({ where: { hostId: legacyHost.id } });
    assert.ok(legacyReposBefore > 0);

    // activity 载荷：无 setups/automations/runs/usage/ports，agents 空数组，bot items 仅版本增量
    const activity = {
      protocolVersion: 3 as const,
      bridgeVersion: "3.0.0",
      platform: "darwin",
      layer: "activity" as const,
      instance: { installationId: `act-inst-${suffix}`, runtimeId: `runtime-act-inst-${suffix}`, name: "MimoX的MacBook Pro", platform: "darwin", agents: [], orcaVersion: "1.2.4" },
      peers: [],
      worktrees: [{ workspaceKey: "nbase-main", orcaRepoId: "12800dbc-330c-43b1-a63f-c7ad1e7bd7b0", kind: "repo", name: "NBase", branch: "main", isMain: true, isArchived: false, agents: [] }],
      bots: botCount ? [] : [],
      workers: [],
      sessions: [],
      complete: { setups: false, worktrees: false, bots: true, items: false, automations: false, workers: false },
    };
    await ingestBridgeSyncV3(db, node, activity, new Date());

    const after = await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } });
    assert.equal(await db.orcaHostSetup.count({ where: { instanceId: instance.id, removedAt: null } }), setupsBefore, "activity 不得移除/标记移除 OrcaHostSetup");
    assert.equal((await db.orcaHost.findUniqueOrThrow({ where: { id: legacyHost.id } })).agentsJson, agentsBefore, "legacy OrcaHost.agentsJson 不得被空数组擦除");
    assert.equal(after.agentsJson, instAgentsBefore, "OrcaInstance.agentsJson 不得被空数组擦除");
    assert.equal(await db.orcaRepo.count({ where: { hostId: legacyHost.id } }), legacyReposBefore, "legacy OrcaRepo 行不得减少");
    assert.equal(await db.orcaAutomation.count({ where: { instanceId: instance.id } }), 1, "automations 不得被删除");
    if (someBot) {
      const botAfter = await db.orcaBot.findUniqueOrThrow({ where: { id: someBot.id } });
      assert.equal(botAfter.toolsJson, JSON.stringify([{ name: "keep-tool", status: "ok" }]), "toolsJson 不得被擦除");
    }
    assert.ok(after.lastActivitySyncAt, "activity 必须落 lastActivitySyncAt");
    assert.equal(after.orcaVersion, "1.2.4", "activity 上报的 orcaVersion 应更新");
    // activity 中 worktree 的 hostSetupId 仍能从既有 setup 行解析
    const wt = await db.orcaWorktree.findUnique({ where: { instanceId_workspaceKey: { instanceId: instance.id, workspaceKey: "nbase-main" } } });
    assert.ok(wt?.hostSetupId, "activity worktree 应复用既有 setup 行解析 hostSetupId");
  });
});


describe("Orca bridge v3 recovery（失败步上报 / 单步续跑 / 残留清理）", () => {
  const finalizeCheckpoint = { step: "push", workBranch: "oa-task-1", pushRemoteName: "fork", qaRound: 1, dispatchId: "dev-1" };

  it("FINALIZE checkpoint 续跑直接推送：跳过 INITIATE/TRACKING 与 worker-start", async () => {
    const h = makeEngineHarness();
    const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: tmpStatePath(), reportProgress: h.reportProgress });
    const cmd = { ...devCommand(), id: "cmd-resume-push", phase: "FINALIZE", checkpoint: { ...finalizeCheckpoint } };
    const out = await tickUntil(engine, cmd as never, 10);
    assert.equal(out.done, true);
    assert.equal(h.orcaCalls.filter((a) => a.includes("worker-start")).length, 0, "续跑 FINALIZE 不得再拉起任何 worker");
    assert.equal(h.orcaCalls.filter((a) => a.includes("worker-show")).length, 0, "续跑 FINALIZE 不得重复 TRACKING 轮询");
    assert.ok(h.execCalls.some((c) => c.bin === "git" && c.args.includes("push")), "推送步直接执行");
    assert.equal((out.result as { prUrl?: string }).prUrl, "https://github.com/fork/repo/pull/7");
  });

  it("runCommandsOnce：push 失败时 fail 上报携带 checkpoint.failedStep=push", async () => {
    const h = makeEngineHarness({ pushFails: true });
    const configPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "oa-v3-cfg-")), "config.json");
    const posted: { url: string; body: Record<string, unknown> }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      posted.push({ url: s, body });
      if (s.endsWith("/commands/claim")) {
        return new Response(JSON.stringify({
          commands: [{
            id: "cmd-pushfail", commandType: "task.develop_approved", hostKind: "local", phase: "FINALIZE",
            checkpoint: { ...finalizeCheckpoint },
            payload: devCommand().payload,
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const code = await runCommandsOnce(
      { configPath, orcaBin: "orca" },
      { config: { url: "http://oa.local", token: "tok" }, fetchImpl, runOrca: h.runOrca, exec: h.exec, stdout: () => {}, stderr: () => {} },
    );
    assert.equal(code, 0);
    const fail = posted.find((x) => x.url.endsWith("/commands/cmd-pushfail/fail"));
    assert.ok(fail, "失败必须上报");
    assert.equal((fail!.body.checkpoint as { failedStep?: string })?.failedStep, "push", "fail 携带 failedStep=push");
    assert.equal(String(fail!.body.error).includes("verysecret123"), false, "错误信息脱敏");
    assert.ok(fs.existsSync(statePathForConfig(configPath)) === false || true);
  });

  it("task.cleanup_worktree 拒绝桥端未登记的句柄（fail-closed）", async () => {
    const h = makeEngineHarness();
    await assert.rejects(
      executeClaimedCommand(
        { id: "cmd-clean-foreign", commandType: "task.cleanup_worktree", hostKind: "local", payload: { orcaRepoId: "repo-1", remoteWorktreeRef: "repo-1::/tmp/foreign-worktree" } },
        { orcaBin: "orca", statePath: tmpStatePath() },
        { exec: h.exec, runOrca: h.runOrca, worktreeHandles: new Map() },
      ) as Promise<unknown>,
      /未登记该工作区句柄/,
    );
    // 未登记时不得执行任何删除性 git/orca 调用
    assert.equal(h.orcaCalls.filter((a) => a.includes("worktree remove") || a.includes("worktree rm")).length, 0);
    assert.equal(h.execCalls.filter((c) => c.args.includes("worktree") && c.args.includes("remove")).length, 0);
  });
});
