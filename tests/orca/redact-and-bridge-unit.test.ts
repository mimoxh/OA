import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactSecrets as serverRedact } from "@/lib/orca/redact";
import { parseGitRemote } from "@/lib/orca/remotes";
import {
  collapseEntries,
  collectFromOrca,
  parseGitRemoteUrl,
  redactSecrets as bridgeRedact,
  resolveOrcaBin,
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
    assert.deepEqual(readCalls, ["orca_session_id:s-changed"], "未变化会话不应重复拉取正文");
    const changed = localHost.sessions.find((s) => s.orcaSessionId === "s-changed");
    assert.ok(changed && Array.isArray(changed.entries));
    assert.ok(changed.entries[0].content.includes("AUTH_SECRET=[REDACTED]"));
  });
});
