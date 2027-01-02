import "./setup-db";
import { renderPage, setSessionUser } from "../oa-5tasks/render";
import { textOf } from "../oa-5tasks/support";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { saveCompanyName } from "@/app/(app)/settings/actions";
import CompanyPage from "@/app/(app)/settings/company/page";
import { getDisabledApps } from "@/lib/apps-store";
import { getCompanyName } from "@/lib/company";
import { db } from "@/lib/db";

const ids: Record<string, string> = {};
before(async () => {
  for (const [key, permissions] of Object.entries({ admin: ["admin"], apps: ["settings:apps"], member: ["docs:view", "settings:audit"] })) {
    const role = await db.role.create({ data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2 } });
    ids[key] = (await db.user.create({ data: { email: `${key}@print.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
});
after(() => db.$disconnect());

const save = async (key: string | null, name: string) => {
  setSessionUser(key && ids[key]);
  return saveCompanyName(name);
};

describe("公司名称", () => {
  it("默认没有；能管理应用的成员可以改，改后只留一条；清空即删除", async () => {
    assert.equal(await getCompanyName(db), null);
    assert.equal((await save("apps", "  上海星辰科技有限公司 ")).ok, true);
    assert.equal(await getCompanyName(db), "上海星辰科技有限公司");
    assert.equal((await save("admin", "100%_甲:乙 (集团)")).ok, true);
    assert.equal(await getCompanyName(db), "100%_甲:乙 (集团)");
    assert.equal(await db.appSetting.count(), 1);
    assert.equal((await save("admin", "")).ok, true);
    assert.equal(await getCompanyName(db), null);
    assert.equal(await db.appSetting.count(), 0);
    assert.deepEqual((await db.auditLog.findMany({ where: { entityType: "company" }, orderBy: { createdAt: "asc" } })).map((l) => l.detail), ["上海星辰科技有限公司", "100%_甲:乙 (集团)", "已清空"]);
  });

  it("普通成员、未登录、超长、含换行都不能保存", async () => {
    for (const [key, name] of [["member", "甲"], [null, "甲"], ["admin", "长".repeat(61)], ["admin", "甲\n乙"]] as const) {
      assert.equal((await save(key, name)).ok, false, String(key));
    }
    assert.equal(await db.appSetting.count(), 0);
  });

  it("不影响应用启停的判断", async () => {
    const before = await getDisabledApps(db);
    await save("admin", "crm");
    assert.deepEqual(await getDisabledApps(db), before);
    await save("admin", "");
  });

  it("设置页只给能管理应用的成员", async () => {
    assert.match(textOf(await renderPage(ids.apps, () => CompanyPage(), { pathname: "/settings/company" })), /公司名称/);
    await assert.rejects(renderPage(ids.member, () => CompanyPage(), { pathname: "/settings/company" }), /没有权限/);
  });
});
