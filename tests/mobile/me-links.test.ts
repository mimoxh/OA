import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { meLinks } from "@/app/(app)/me/me-links";

const noInbox = (links: { href: string; label: string }[]) => !links.some((l) => l.href.startsWith("/inbox") || l.label.includes("收件箱"));

describe("meLinks（手机「我的」页入口）", () => {
  it("普通成员有个人资料、我的机器人与 AI 模型服务，不含收件箱", () => {
    const links = meLinks({ permissions: ["docs:view", "oa:view", "webhook:use", "ai:use"], bots: true });
    assert.deepEqual(links.map((l) => l.href), ["/settings/profile", "/settings/bots", "/settings/ai?tab=providers"]);
    assert.ok(noInbox(links));
  });

  it("超级管理员多一个管理后台（成员页），同样不含收件箱", () => {
    const links = meLinks({ permissions: ["admin"], bots: true });
    assert.deepEqual(links.map((l) => l.href), ["/settings/profile", "/settings/bots", "/settings/ai?tab=providers", "/settings/members"]);
    assert.ok(noInbox(links));
  });

  it("没有机器人权限点时不显示机器人与 AI 模型服务；只被授权了 Orca Bot 时只多「我的机器人」", () => {
    const hrefs = (bots: boolean) => meLinks({ permissions: ["oa:view"], bots }).map((l) => l.href);
    assert.deepEqual(hrefs(false), ["/settings/profile"]);
    assert.deepEqual(hrefs(true), ["/settings/profile", "/settings/bots"]);
  });

  it("分级管理员的管理后台指向其第一个有权限的后台页", () => {
    assert.equal(meLinks({ permissions: ["settings:audit"], bots: false }).at(-1)?.href, "/settings/audit");
    assert.equal(meLinks({ permissions: ["settings:roles", "settings:audit"], bots: false }).at(-1)?.href, "/settings/roles");
  });
});
