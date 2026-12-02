import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { meLinks } from "@/app/(app)/me/me-links";

const noInbox = (links: { href: string; label: string }[]) => !links.some((l) => l.href.startsWith("/inbox") || l.label.includes("收件箱"));

describe("meLinks（手机「我的」页入口）", () => {
  it("普通成员有个人资料、我的 Webhook 机器人与 AI 助手，不含收件箱", () => {
    const links = meLinks({ permissions: ["docs:view", "oa:view", "webhook:use", "ai:use"] });
    assert.deepEqual(links.map((l) => l.href), ["/settings/profile", "/settings/webhooks", "/settings/ai"]);
    assert.ok(noInbox(links));
  });

  it("超级管理员多一个管理后台（成员页），同样不含收件箱", () => {
    const links = meLinks({ permissions: ["admin"] });
    assert.deepEqual(links.map((l) => l.href), ["/settings/profile", "/settings/webhooks", "/settings/ai", "/settings/members"]);
    assert.ok(noInbox(links));
  });

  it("没有 webhook:use / ai:use 时不显示机器人与 AI 助手入口", () => {
    const links = meLinks({ permissions: ["oa:view"] });
    assert.deepEqual(links.map((l) => l.href), ["/settings/profile"]);
  });

  it("分级管理员的管理后台指向其第一个有权限的后台页", () => {
    assert.equal(meLinks({ permissions: ["settings:audit"] }).at(-1)?.href, "/settings/audit");
    assert.equal(meLinks({ permissions: ["settings:roles", "settings:audit"] }).at(-1)?.href, "/settings/roles");
  });
});
