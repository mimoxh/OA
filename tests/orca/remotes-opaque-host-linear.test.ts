// 文本脱敏的 urlHostname 对整个字符串不设上限（maxChars: Infinity），非特殊 scheme 的超长主机是 opaque host、照常交给解析器：
// 不卡住进程全靠「opaque host 不做 IDNA，解析是线性的」。macOS 上本来就是线性，这里的检验在 Linux x64 的 CI 上。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isInternalWebUrl, redactInternalHosts } from "@/lib/orca/remotes";
import { assertLinearTime } from "../linear-time";

const internalSsh = (n: number) => `ssh://git@${"例．".repeat(n)}home．arpa/org/repo.git`;
const publicGit = (n: number) => `git://${"例．".repeat(n)}example．com/x`;

describe("非特殊 scheme 的超长主机：文本脱敏线性完成", () => {
  it("内网后缀的 ssh:// 遮成 [内网地址]、判内网；公网写法的 git:// 原样保留、判公网", () => {
    const ssh = internalSsh(8000);
    const git = publicGit(8000);
    assert.equal(redactInternalHosts(ssh), "[内网地址]");
    assert.equal(redactInternalHosts(`见 ${ssh} 失败`), "见 [内网地址] 失败");
    assert.equal(isInternalWebUrl(ssh), true);
    assert.equal(redactInternalHosts(git), git);
    assert.equal(isInternalWebUrl(git), false);
  });

  it("redactInternalHosts 与 isInternalWebUrl 的 CPU 时间随长度线性增长", async () => {
    for (const [name, input] of [["ssh:// 内网后缀", internalSsh], ["git:// 公网", publicGit]] as const) {
      await assertLinearTime(`redactInternalHosts：${name}`, (s) => redactInternalHosts(s), input, 8000, 1000);
      await assertLinearTime(`isInternalWebUrl：${name}`, (s) => isInternalWebUrl(s), input, 8000, 1000);
    }
  });
});
