// 更新卡片各状态与入口可见性：渲染真实组件与页面
import "./setup-db";
import { renderNode, renderPage } from "../oa-5tasks/render";
import { all, textOf } from "../oa-5tasks/support";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { db } from "@/lib/db";
import SettingsLayout from "@/app/(app)/settings/layout";
import MePage from "@/app/(app)/me/page";
import UpdatePage from "@/app/(app)/settings/update/page";
import { UpdateCard } from "@/components/settings/update-card";
import type { UpdateStatus } from "@/lib/update/shared";

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
let admin: string;
let member: string;

const available: UpdateStatus = {
  state: "available",
  updateAvailable: true,
  updaterConfigured: true,
  current: { version: "0.1.8", commit: OLD, builtAt: "2026-12-20T10:00:00Z" },
  latest: { version: "0.1.9", commit: NEW, builtAt: "2026-12-28T10:00:00Z" },
  source: "GHCR",
  sourceNote: null,
  checkedAt: "2026-12-28T12:00:00Z",
  error: null,
};

const card = (over: Partial<UpdateStatus> = {}) => {
  const root = renderNode(createElement(UpdateCard, { initial: { ...available, ...over } }));
  const button = (label: string) => all(root, (e) => e.tag === "button").find((b) => textOf(b).includes(label))!;
  return { text: textOf(root), disabled: (label: string) => "disabled" in button(label).attrs };
};

before(async () => {
  Object.assign(process.env, { OA_IMAGE_COMMIT: OLD, OA_UPDATE_FORGEJO_IMAGE: "http://127.0.0.1:1/mimox/oa-suite:latest" });
  const user = async (name: string, permissions: string[]) => {
    const role = await db.role.create({ data: { key: name, name, permissions: JSON.stringify(permissions), permVersion: 2 } });
    return (await db.user.create({ data: { email: `${name}@test.local`, name, passwordHash: "x", roleId: role.id } })).id;
  };
  admin = await user("ui-admin", ["settings:apps"]);
  member = await user("ui-member", ["docs:view", "settings:audit"]);
  await db.imageUpdateState.create({ data: { id: "oa-suite", source: "Forgejo", latestRevision: NEW, latestDigest: `sha256:${"a".repeat(64)}`, checkedAt: new Date() } });
});

after(async () => {
  delete process.env.OA_IMAGE_COMMIT;
  delete process.env.OA_UPDATE_FORGEJO_IMAGE;
  await db.$disconnect();
});

describe("更新卡片", () => {
  it("有新版本且接入更新器：显示两边版本，可以更新", () => {
    const c = card();
    for (const s of ["有新版本", "0.1.8", "1111111", "0.1.9", "2222222", "GHCR"]) assert.ok(c.text.includes(s), s);
    assert.equal(c.disabled("一键更新并重启"), false);
    assert.ok(!c.text.includes("未接入自动更新器"));
  });

  it("未接入更新器：按钮不可用，给出两种手动方式", () => {
    const c = card({ updaterConfigured: false });
    assert.equal(c.disabled("一键更新并重启"), true);
    for (const s of ["未接入自动更新器", "bash update-oa.sh", "↑"]) assert.ok(c.text.includes(s), s);
  });

  it("已是最新、检查失败、未配置、更新中、尚未检查", () => {
    const latest = card({ state: "latest", updateAvailable: false });
    assert.ok(latest.text.includes("已是最新") && latest.disabled("一键更新并重启"));
    const error = card({ state: "error", updateAvailable: false, error: "GHCR：无法连接" });
    assert.ok(error.text.includes("检查失败") && error.text.includes("GHCR：无法连接"));
    const none = card({ state: "unconfigured", updateAvailable: false, latest: null });
    assert.ok(none.text.includes("未配置远程源") && none.disabled("立即检查"));
    const updating = card({ state: "updating" });
    assert.ok(updating.text.includes("正在更新") && updating.disabled("一键更新并重启") && updating.disabled("立即检查"));
    assert.ok(card({ state: "unknown", updateAvailable: false, checkedAt: null, latest: null }).text.includes("尚未检查"));
  });
});

describe("入口只给能管理更新的人", () => {
  const layout = (id: string) => renderPage(id, () => SettingsLayout({ children: null, params: Promise.resolve({}) } as never), { pathname: "/settings/profile" });
  const me = (id: string) => renderPage(id, () => MePage(), { pathname: "/me" });

  it("管理员：设置导航有入口和「有新版本」，手机「我的」有直达入口", async () => {
    const nav = textOf(await layout(admin));
    assert.ok(nav.includes("版本与更新") && nav.includes("有新版本"));
    assert.ok(textOf(await me(admin)).includes("OA 有新版本"));
  });

  it("普通成员（含只有审计权限的后台成员）看不到任何入口，也打不开页面", async () => {
    const nav = textOf(await layout(member));
    assert.ok(nav.includes("操作审计") && !nav.includes("版本与更新") && !nav.includes("有新版本"));
    assert.ok(!textOf(await me(member)).includes("新版本"));
    await assert.rejects(renderPage(member, () => UpdatePage(), { pathname: "/settings/update" }), /没有权限/);
  });
});
