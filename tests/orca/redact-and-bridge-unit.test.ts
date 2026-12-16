import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { symlinkFileOrJunction } from "./platform";
import { nextTurn } from "../wait";
import { describe, it } from "node:test";
import { resolveOriginFromHeaders } from "@/lib/orca/bridge";
import { redactSecrets as serverRedact } from "@/lib/orca/redact";
import { parseGitRemote, safeExternalWebUrl, sanitizeRepoWebUrl } from "@/lib/orca/remotes";
import { parseRemotesJson, parseToolGroupContent, parseWorktreesJson, projectRepoForMember, sanitizeWorktreeId as serverSanitizeWorktreeId } from "@/lib/orca/types";
import {
  collapseEntries,
  collectFromOrca,
  parseGitRemoteUrl,
  redactSecrets as bridgeRedact,
  resolveOrcaBin,
  runWatch,
  sanitizeExternalUrl,
  sanitizeWorktreeId as bridgeSanitizeWorktreeId,
} from "../../scripts/orca/oa-orca-bridge.mjs";

describe("Orca 敏感凭据强脱敏（桥接器本地 + 服务端纵深防御一致）", () => {
  const cases: { name: string; input: string; leak: RegExp; expectContains?: string }[] = [
    {
      name: "Authorization: Bearer 与裸 Bearer Token",
      input: "curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.superSecretPayload123' and Bearer my_secret_token_987654321",
      leak: /superSecretPayload123|my_secret_token_987654321/,
      expectContains: "Authorization: Bearer [REDACTED]",
    },
    {
      name: "OpenAI / Anthropic sk- 密钥",
      input: "OPENAI_API_KEY=sk-proj-AbCdEf1234567890XyZ987654321",
      leak: /sk-proj-AbCdEf1234567890XyZ987654321/,
      expectContains: "[REDACTED]",
    },
    {
      name: "GitHub classic & fine-grained PAT",
      input: "token1=ghp_1234567890abcdefghij1234567890ab token2=github_pat_11ABCDEFG_0123456789abcdef0123456789",
      leak: /ghp_1234567890|github_pat_11ABCDEFG/,
    },
    {
      name: "GitLab PAT 与 Slack Token",
      input: "gl=glpat-AbCdEfGhIjKlMnOpQrSt slack=xoxb-123456789012-123456789012-abcdefghijklmnop",
      leak: /glpat-AbCdEf|xoxb-123456789012/,
    },
    {
      name: "OA 同步与配对 Token + AUTH_SECRET",
      input: "bridge=oa_orca_SecretBridgeToken999 pair=oapair_OneTimeSecret888 AUTH_SECRET=\"prod-super-secret-value\"",
      leak: /SecretBridgeToken999|OneTimeSecret888|prod-super-secret-value/,
      expectContains: "AUTH_SECRET=[REDACTED]",
    },
    {
      name: "URL 查询串敏感参数（token / api_key / secret / password）",
      input: "https://api.example.com/v1?token=tok12345&api_key=key999&secret=sec777&password=pw888&page=2",
      leak: /tok12345|key999|sec777|pw888/,
      expectContains: "page=2",
    },
    {
      name: "多行 PEM 私钥块",
      input: "key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890secret\nline2secret\n-----END RSA PRIVATE KEY-----\ndone",
      leak: /MIIEpAIBAAKCAQEA|line2secret/,
      expectContains: "key:\n[REDACTED]\ndone",
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      for (const fn of [bridgeRedact, serverRedact]) {
        const out = fn(c.input);
        assert.doesNotMatch(out, c.leak);
        assert.match(out, /\[REDACTED\]/);
        if (c.expectContains) assert.ok(out.includes(c.expectContains), `expected ${c.expectContains} in ${out}`);
      }
    });
  }

  it("保留正常 Markdown、代码、Commit SHA 与中文正文不被误伤", () => {
    const clean = "## 方案说明\n\nCommit `8a6a08e` 已合入 `oa-orca-plugin-p1` 分支。\n\n| 模块 | 状态 |\n|---|---|\n| Orca | 完成 |";
    assert.equal(bridgeRedact(clean), clean);
    assert.equal(serverRedact(clean), clean);
  });
});

describe("Git 远端解析与 Orca CLI 桥接工具函数", () => {
  it("识别 GitHub / GitLab / Forgejo 远端并剥离 URL 凭据", () => {
    for (const parser of [parseGitRemote, parseGitRemoteUrl]) {
      const gh = parser("origin", "git@github.com:mimoxh/damail_desktop.git");
      assert.equal(gh.provider, "github");
      assert.equal(gh.webUrl, "https://github.com/mimoxh/damail_desktop");

      const fg = parser("gitea", "http://user:pass@192.168.124.220:3000/mimox/OA.git");
      assert.equal(fg.provider, "forgejo");
      assert.equal(fg.webUrl, "http://192.168.124.220:3000/mimox/OA");
      assert.ok(!fg.url.includes("pass"));

      const gl = parser("origin", "https://gitlab.example.com/team/core.git");
      assert.equal(gl.provider, "gitlab");
      assert.equal(gl.webUrl, "https://gitlab.example.com/team/core");
    }
  });

  it("resolveOrcaBin：Linux 非 Orca 终端默认选 orca-ide，避免误触 /usr/bin/orca 屏幕阅读器", () => {
    assert.equal(resolveOrcaBin({}, "linux"), "orca-ide");
    assert.equal(resolveOrcaBin({ ORCA_TERMINAL_HANDLE: "term-1" }, "linux"), "orca");
    assert.equal(resolveOrcaBin({ ORCA_CLI_COMMAND: "/opt/orca/bin/orca" }, "linux"), "/opt/orca/bin/orca");
    assert.equal(resolveOrcaBin({}, "darwin"), "orca");
    assert.equal(resolveOrcaBin({}, "win32"), "orca");
    assert.equal(resolveOrcaBin({}, "darwin", "/custom/orca"), "/custom/orca");
  });

  it("collapseEntries：折叠连续 tool 调用为轻量芯片并脱敏对话消息", () => {
    const collapsed = collapseEntries([
      { kind: "message", role: "user", text: "请排查 token=sk-test1234567890abcdef" },
      { kind: "tool", name: "read_file", state: "completed" },
      { kind: "tool", name: "read_file", state: "completed" },
      { kind: "tool", name: "run_command", state: "failed" },
      { kind: "message", role: "assistant", text: "已修复，Bearer eyJhbGciOiJIUzI1NiJ9.secret999 已移除。" },
    ]);
    assert.equal(collapsed.length, 3);
    assert.equal(collapsed[0].kind, "message");
    assert.equal(collapsed[0].role, "user");
    assert.ok(collapsed[0].content.includes("[REDACTED]"));
    assert.ok(!collapsed[0].content.includes("sk-test1234567890abcdef"));

    assert.equal(collapsed[1].kind, "tool_group");
    const tg = JSON.parse(collapsed[1].content);
    assert.equal(tg.count, 3);
    assert.equal(tg.tools.find((t: { name: string }) => t.name === "read_file").count, 2);
    assert.equal(tg.tools.find((t: { name: string }) => t.name === "run_command").failed, 1);

    assert.equal(collapsed[2].kind, "message");
    assert.equal(collapsed[2].role, "assistant");
    assert.ok(!collapsed[2].content.includes("secret999"));
  });

  it("collectFromOrca：离线 paired server 不阻塞其余主机采集，且仅对变更会话调用 agent read", async () => {
    const readCalls: string[] = [];
    const mockExec = async (_bin: string, args: string[]) => {
      const joined = args.join(" ");
      if (joined.startsWith("host list")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              hosts: [
                { kind: "local", id: "local", name: "this machine", machineName: "MacBook-Pro", platform: "darwin" },
                { kind: "environment", id: "env-offline", name: "192.168.124.99", platform: "win32" },
              ],
            },
          }),
        };
      }
      if (args.includes("192.168.124.99")) {
        return { ok: false, stdout: "", stderr: "ETIMEDOUT", error: "ETIMEDOUT" };
      }
      if (joined.startsWith("agent installed")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { agents: [{ id: "antigravity", name: "Antigravity", default: true }] } }) };
      }
      if (joined.startsWith("agent models")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", isDefault: true }] } }) };
      }
      if (joined.startsWith("project setups")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { setups: [{ id: "r1", repoId: "r1", displayName: "OA", path: "/Users/dev/OA", kind: "git" }] },
          }),
        };
      }
      if (joined.startsWith("repo list")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { repos: [] } }) };
      }
      if (joined.startsWith("worktree ps")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }) };
      }
      if (joined.startsWith("bot list")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { bots: [{ id: "b1", name: "Mimo", agent: "antigravity", paused: false, specialty: "总负责编排" }] },
          }),
        };
      }
      if (joined.startsWith("bot chats")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                { id: "s-unchanged", title: "旧对话", lastActivityAt: 1700000000000, closed: false },
                { id: "s-changed", title: "新对话", lastActivityAt: 1700000099000, closed: false },
              ],
            },
          }),
        };
      }
      if (joined.startsWith("bot item list")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { items: [{ uid: "i1", number: 86, title: "Orca 插件", status: "in_progress" }] } }) };
      }
      if (joined.startsWith("agent list")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { agents: [] } }) };
      }
      if (joined.startsWith("agent read")) {
        readCalls.push(args[2]);
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: "done",
              entries: [
                { kind: "message", role: "user", text: "部署参数 AUTH_SECRET=verysecret123" },
                { kind: "message", role: "assistant", text: "已完成检查。" },
              ],
            },
          }),
        };
      }
      return { ok: false, stdout: "", stderr: "unknown" };
    };

    const cachedTimestamp = new Date(1700000000000).toISOString();
    const { payload } = await collectFromOrca(
      { orcaBin: "orca", stateCache: { "local:s-unchanged": `${cachedTimestamp}|waiting` } },
      {
        exec: mockExec,
        collectLocalGitInfo: async () => ({
          remotes: [parseGitRemoteUrl("origin", "https://github.com/org/OA.git")],
          currentBranch: "main",
          defaultBranch: "main",
          recentCommits: [],
        }),
      },
    );

    assert.equal(payload.hosts.length, 2);
    const localHost = payload.hosts.find((h) => h.orcaHostId === "local");
    const offlineHost = payload.hosts.find((h) => h.orcaHostId === "env-offline");
    assert.ok(localHost && offlineHost);
    assert.equal(localHost.online, true);
    assert.equal(offlineHost.online, false);
    assert.deepEqual(readCalls, ["--id=orca_session_id:s-changed"], "未变化会话不应重复拉取正文");
    const changed = localHost.sessions.find((s) => s.orcaSessionId === "s-changed");
    assert.ok(changed && Array.isArray(changed.entries));
    assert.equal(changed.entries[0].content.includes("AUTH_SECRET=[REDACTED]"), true);
  });
});

describe("QA 回归专项：worktreeId 路径剥离 / 4 处脱敏纵深防御 / 软链入口 / watch 退出 / Windows orca.exe / Origin 推导", () => {
  it("Major 1：桥接器与服务端双端剥离 worktreeId 中的 macOS / Windows 宿主机绝对路径", () => {
    const unixReal = "12800dbc-1234-5678-9abc-def012345678::/Users/mimox/orca/workspaces/OA/oa-orca-plugin-p1";
    const winReal = "9a0467d6-aaaa-bbbb-cccc-ddddeeeeffff::D:\\system_files\\projects\\OA";
    const bareWin = "C:/Users/admin/secret-workspace";

    for (const fn of [bridgeSanitizeWorktreeId, serverSanitizeWorktreeId]) {
      const sUnix = fn(unixReal);
      const sWin = fn(winReal);
      const sBare = fn(bareWin);
      assert.match(sUnix, /^12800dbc-1234-5678-9abc-def012345678::wt_[a-f0-9]{12}$/);
      assert.match(sWin, /^9a0467d6-aaaa-bbbb-cccc-ddddeeeeffff::wt_[a-f0-9]{12}$/);
      assert.match(sBare, /^wt_[a-f0-9]{12}$/);
      // 稳定幂等：已经哈希化的 ID 不被二次改写
      assert.equal(fn(sUnix), sUnix);
      for (const out of [sUnix, sWin, sBare]) {
        assert.doesNotMatch(out, /\/Users\/|D:\\|C:\/|mimox|system_files/i);
      }
    }

    // 纵深防御：即使数据库遗留未剥离的旧 worktreesJson，projectRepoForMember 也强制剥离路径
    const memberRepo = projectRepoForMember({
      id: "r1",
      repoKey: "h1:repo-1",
      hostId: "h1",
      orcaRepoId: "repo-1",
      orcaProjectId: "git:oa",
      displayName: "OA",
      localPath: "/Users/mimox/secret/OA",
      kind: "git",
      remotesJson: JSON.stringify([{ name: "origin", url: "https://user:pass@github.com/org/oa.git?token=leak123", provider: "github", webUrl: "https://user:pass@github.com/org/oa?secret=leak456" }]),
      currentBranch: "main",
      defaultBranch: "main",
      recentCommitsJson: "[]",
      worktreesJson: JSON.stringify([
        {
          worktreeId: unixReal,
          name: "/Users/mimox/orca/workspaces/OA/oa-orca-plugin-p1",
          branch: "refs/heads/oa-orca-plugin-p1",
          isMain: false,
          state: "working",
          agent: "antigravity",
        },
        {
          worktreeId: winReal,
          name: "D:\\system_files\\projects\\OA",
          branch: "main",
          isMain: true,
          state: "idle",
          agent: null,
        },
      ]),
      lastSyncedAt: new Date("2026-12-08T00:00:00Z"),
      host: { name: "MimoDesktop", online: true, platform: "darwin" },
    });

    const serialized = JSON.stringify(memberRepo);
    assert.doesNotMatch(serialized, /\/Users\/|D:\\|C:\/|mimox|system_files|leak123|leak456|pass@/i);
    assert.equal(memberRepo.worktrees[0].name, "oa-orca-plugin-p1");
    assert.equal(memberRepo.worktrees[1].name, "OA");
    assert.equal(memberRepo.remotes[0].hostLabel, "GitHub");
    assert.ok(!("url" in memberRepo.remotes[0]));
    assert.ok(!("webUrl" in memberRepo.remotes[0]));
  });

  it("Major 4：tool_group 工具名、linkedPr/linkedIssue 标题与 URL、remotes 兜底分支与外链全部脱敏", () => {
    const collapsed = collapseEntries([
      { kind: "tool", name: "http_sk-proj-ToolSecretKey1234567890", state: "completed" },
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0].kind, "tool_group");
    assert.ok(!collapsed[0].content.includes("ToolSecretKey1234567890"));
    assert.ok(collapsed[0].content.includes("[REDACTED]"));

    const parsedTg = parseToolGroupContent(JSON.stringify({ count: 1, tools: [{ name: "run_ghp_1234567890abcdefghij1234567890ab", count: 1 }] }));
    assert.ok(parsedTg && !parsedTg.tools[0].name.includes("ghp_1234567890"));

    // remotes 兜底分支（非标准格式但含密钥）
    for (const parser of [parseGitRemote, parseGitRemoteUrl]) {
      const fb = parser("custom", "custom-proto://repo?token=custom_tok_999&sk=sk-proj-FallbackSecret999999");
      assert.ok(!fb.url.includes("custom_tok_999"));
      assert.ok(!fb.url.includes("FallbackSecret999999"));
      assert.ok(fb.url.includes("[REDACTED]"));
    }

    // parseRemotesJson & sanitizeRepoWebUrl & safeExternalWebUrl
    const rems = parseRemotesJson(
      JSON.stringify([{ name: "origin", url: "https://github.com/org/repo?token=rem_tok_777", provider: "github", webUrl: "https://u:p@github.com/org/repo?api_key=web_leak_888" }]),
    );
    assert.equal(rems[0].webUrl, "https://github.com/org/repo");
    assert.ok(!JSON.stringify(rems).includes("rem_tok_777"));
    assert.ok(!JSON.stringify(rems).includes("web_leak_888"));
    assert.equal(sanitizeRepoWebUrl("https://u:p@github.com/org/repo.git?token=x"), "https://github.com/org/repo");

    for (const urlFn of [safeExternalWebUrl, sanitizeExternalUrl]) {
      const cleanPrUrl = urlFn("https://alice:topsecret@github.com/org/repo/pull/86?token=pr_tok_123&tab=files");
      assert.equal(cleanPrUrl, "https://github.com/org/repo/pull/86?tab=files");
      assert.equal(urlFn("javascript:alert(1)"), null);
    }

    // parseWorktreesJson 纵深防御 linkedPr / linkedIssue
    const wts = parseWorktreesJson(
      JSON.stringify([
        {
          worktreeId: "r1::/Users/mimox/repo",
          name: "fix-sk-proj-WorktreeNameSecret12345",
          branch: "feat/ghp_1234567890abcdefghij1234567890ab",
          linkedPr: {
            title: "Fix Bearer eyJhbGciOiJIUzI1NiJ9.PrTitleSecret123",
            url: "https://u:pw@github.com/org/repo/pull/86?access_token=pr_secret_777",
            number: 86,
            state: "open",
          },
          linkedIssue: {
            title: "Leak AUTH_SECRET=issue_secret_888",
            url: "https://u:pw@github.com/org/repo/issues/12?secret=issue_url_999",
            number: 12,
          },
        },
      ]),
    );
    const wtJson = JSON.stringify(wts);
    assert.doesNotMatch(wtJson, /\/Users\/mimox|WorktreeNameSecret|ghp_1234567890|PrTitleSecret|pr_secret_777|issue_secret_888|issue_url_999|u:pw/);
    assert.ok(wts[0].linkedPr?.title?.includes("[REDACTED]"));
    assert.equal(wts[0].linkedPr?.url, "https://github.com/org/repo/pull/86");
    assert.equal(wts[0].linkedIssue?.url, "https://github.com/org/repo/issues/12");
  });

  it("Major 5：通过符号链接（如 /tmp 软链）调用 oa-orca-bridge.mjs --help / --status 正常输出不静默退出", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-bridge-symlink-"));
    const linkPath = path.join(tmpDir, "oa-orca-bridge-link.mjs");
    const targetPath = path.resolve(process.cwd(), "scripts/orca/oa-orca-bridge.mjs");
    try {
      const entryPath = symlinkFileOrJunction(targetPath, linkPath);
      const helpOut = execFileSync(process.execPath, [entryPath, "--help"], { encoding: "utf8" });
      assert.match(helpOut, /OA <-> Orca 同步桥接器/);

      const statusOut = execFileSync(process.execPath, [entryPath, "--status", "--config", path.join(tmpDir, "missing.json")], {
        encoding: "utf8",
      });
      assert.match(statusOut, /尚未配对/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Minor 8：resolveOriginFromHeaders 优先 origin/referer 协议，对 RFC1918 局域网与 .local 回退 http", () => {
    const makeGet = (map: Record<string, string>) => (name: string) => map[name.toLowerCase()] ?? null;
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "192.168.124.220:3001" }), undefined), "http://192.168.124.220:3001");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "10.20.30.40:3000" }), undefined), "http://10.20.30.40:3000");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "172.16.0.9:3000" }), undefined), "http://172.16.0.9:3000");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "nas.local:3000" }), undefined), "http://nas.local:3000");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "oa.example.com" }), undefined), "https://oa.example.com");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "oa.example.com", origin: "http://oa.example.com" }), undefined), "http://oa.example.com");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "oa.example.com", referer: "http://oa.example.com/orca" }), undefined), "http://oa.example.com");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "192.168.124.220:3001", "x-forwarded-proto": "https" }), undefined), "https://192.168.124.220:3001");
    assert.equal(resolveOriginFromHeaders(makeGet({ host: "192.168.124.220:3001" }), "https://public.oa.test/"), "https://public.oa.test");
  });

  it("Minor 11：runWatch 收到 SIGINT/SIGTERM 零延迟退出，且 Windows 下自动探测原生 orca.exe", async (t) => {
    // 冻结守护循环的睡眠定时器：只有 SIGINT 叫醒睡眠，runWatch 才会返回
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const signals = new EventEmitter();
    const logs: string[] = [];
    let syncCalls = 0;
    let settled = false;
    const watchPromise = runWatch(
      { intervalSec: 3600 },
      {
        stdout: (s: string) => logs.push(s),
        signals,
        sync: async () => {
          syncCalls++;
          return 0;
        },
      },
    ).finally(() => {
      settled = true;
    });
    // 首轮同步之后只剩 promise 回调就进入睡眠，下一轮事件循环时它已经在睡
    await nextTurn();
    assert.equal(syncCalls, 1);
    assert.equal(settled, false, "首轮同步后应在睡眠中等待下一轮");
    signals.emit("SIGINT");
    await nextTurn();
    assert.equal(settled, true, "SIGINT 后应立即解除睡眠退出，不等睡眠定时器到点");
    assert.equal(await watchPromise, 0);
    assert.equal(syncCalls, 1);
    assert.ok(logs.some((l) => l.includes("已停止守护进程")));

    // Windows 探测：PATH 仅存在 .cmd 时跳过并命中 %LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe
    const localExe = "C:\\Users\\Mimo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe";
    const resolvedFromLocalAppData = resolveOrcaBin(
      { PATH: "C:\\Tools", LOCALAPPDATA: "C:\\Users\\Mimo\\AppData\\Local" },
      "win32",
      null,
      (p: string) => p === localExe,
    );
    assert.equal(resolvedFromLocalAppData, localExe);

    // Windows 探测：PATH 命中 orca.exe 时优先返回 PATH 中的原生 exe
    const pathExe = "D:\\OrcaBin\\orca.exe";
    const resolvedFromPath = resolveOrcaBin(
      { PATH: "C:\\Tools;D:\\OrcaBin", LOCALAPPDATA: "C:\\Users\\Mimo\\AppData\\Local" },
      "win32",
      null,
      (p: string) => p === pathExe || p === localExe,
    );
    assert.equal(resolvedFromPath, pathExe);
  });
});
