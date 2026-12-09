import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalRemoteKey, describeSetupRemotes, normalizeProjectKey } from "@/lib/orca/v3/canonical-remote";

describe("v3 canonicalRemoteKey：23 个边界输入", () => {
  const positive = [
    ["https+.git", "https://github.com/mimoxh/oa.git", "github:mimoxh/oa"],
    ["https 无 .git", "https://github.com/mimoxh/oa", "github:mimoxh/oa"],
    ["owner 大小写归一", "https://github.com/MimoXH/OA.git", "github:mimoxh/oa"],
    ["尾部斜杠", "https://github.com/mimoxh/oa/", "github:mimoxh/oa"],
    ["userinfo token 剥离", "https://token:secret@github.com/mimoxh/oa.git", "github:mimoxh/oa"],
    ["query token 剥离", "https://github.com/mimoxh/oa.git?token=secret#frag", "github:mimoxh/oa"],
    ["ssh:// 端口丢弃", "ssh://git@github.com:2222/mimoxh/oa.git", "github:mimoxh/oa"],
    ["scp github", "git@github.com:mimoxh/oa.git", "github:mimoxh/oa"],
    ["scp LAN", "git@192.168.124.220:mimox/NBase.git", "git:192.168.124.220/mimox/nbase"],
    ["git://", "git://github.com/mimoxh/oa.git", "github:mimoxh/oa"],
    ["http LAN 端口丢弃", "http://192.168.124.220:3000/mimox/NBase.git", "git:192.168.124.220/mimox/nbase"],
    ["www.github.com", "https://www.github.com/mimoxh/oa.git", "github:mimoxh/oa"],
    ["嵌套 GitLab group path", "https://gitlab.example.com/group/sub/Repo.git", "git:gitlab.example.com/group/sub/repo"],
  ] as const;
  for (const [name, input, expected] of positive) {
    it(name, () => assert.equal(canonicalRemoteKey(input), expected));
  }

  const negative = [
    ["Windows 正斜杠盘符", "D:/a/b"],
    ["Windows 反斜杠盘符", "C:\\a\\b"],
    ["UNC", "\\\\server\\share"],
    ["file URL", "file:///x"],
    ["./ 相对路径", "./rel"],
    ["../ 相对路径", "../rel"],
    ["~/ 用户路径", "~/x"],
    ["Unix 绝对路径", "/abs/path"],
    ["空串", ""],
    ["空白", "   "],
    ["host only 无 owner/repo", "https://github.com"],
  ] as const;
  for (const [name, input] of negative) {
    it(name, () => assert.equal(canonicalRemoteKey(input), null));
  }

  it("ssh.github.com 与 normalizeProjectKey", () => {
    assert.equal(canonicalRemoteKey("ssh://git@ssh.github.com:443/mimoxh/oa.git"), "github:mimoxh/oa");
    assert.equal(normalizeProjectKey("github:MimoXH/OA"), "github:mimoxh/oa");
    assert.equal(normalizeProjectKey("git:192.168.124.220/mimox/NBase"), "git:192.168.124.220/mimox/nbase");
    assert.equal(normalizeProjectKey("repo:25c741a2-9a91-499f-b179-c2336f41e1f0"), null);
    assert.equal(normalizeProjectKey(""), null);
  });
});

describe("v3 describeSetupRemotes", () => {
  it("fork origin+upstream：upstream 是 primary/forkOf，origin 是安全 push 远端", () => {
    const out = describeSetupRemotes({
      remotes: [
        { name: "origin", url: "https://github.com/mimoxh/damail_desktop.git" },
        { name: "upstream", url: "https://github.com/gopkg-dev/damail.git" },
      ],
    });
    assert.deepEqual(out, {
      remoteKeys: ["github:gopkg-dev/damail", "github:mimoxh/damail_desktop"],
      primaryKey: "github:gopkg-dev/damail",
      isFork: true,
      forkOfKey: "github:gopkg-dev/damail",
      pushRemoteName: "origin",
      pushRemoteKey: "github:mimoxh/damail_desktop",
    });
  });

  it("fork 只有 upstream：保留 fork 身份但 pushRemoteName 为空，绝不向上游误推", () => {
    const out = describeSetupRemotes({ remotes: [{ name: "upstream", url: "git@github.com:gopkg-dev/damail.git" }] });
    assert.equal(out.primaryKey, "github:gopkg-dev/damail");
    assert.equal(out.isFork, true);
    assert.equal(out.pushRemoteName, null);
    assert.equal(out.pushRemoteKey, null);
  });

  it("OA 双远端：native projectId 命中时优先选 github primary，push 仍走 origin", () => {
    const out = describeSetupRemotes({
      orcaProjectId: "github:mimoxh/oa",
      remotes: [
        { name: "gitea", url: "http://192.168.124.220:3000/mimox/OA.git" },
        { name: "origin", url: "https://github.com/mimoxh/OA" },
      ],
    });
    assert.equal(out.primaryKey, "github:mimoxh/oa");
    assert.equal(out.pushRemoteName, "origin");
    assert.equal(out.pushRemoteKey, "github:mimoxh/oa");
    assert.equal(out.isFork, false);
  });
  it("fork fallback 过滤与 upstream 同 key 的 pushable remote", () => {
    const r = describeSetupRemotes({
      remotes: [
        { name: "mine", url: "git@github.com:gopkg-dev/damail.git" },
        { name: "upstream", url: "git@github.com:gopkg-dev/damail.git" },
      ],
    });
    assert.equal(r.isFork, true);
    assert.equal(r.pushRemoteName, null);
    assert.equal(r.pushRemoteKey, null);
  });

});
