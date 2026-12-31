// OA 工作流 v2 #103：保存导航布局。顺序与收纳一起写入，不合法的请求什么都不改
import "./setup-db";
import "next/headers";
import "next/cache";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { getCurrentUser } from "@/lib/auth/dal";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/token";
import { db } from "@/lib/db";
import { getRailData } from "@/lib/shell/rail";
import { saveRailLayout } from "@/app/(app)/work/actions";

let token = "";
Object.assign(require.cache[require.resolve("next/headers")]!.exports as object, {
  cookies: async () => ({ get: (name: string) => (name === SESSION_COOKIE ? { value: token } : undefined) }),
});

const row = () => db.user.findUniqueOrThrow({ where: { id: "u" }, select: { railOrder: true, railMore: true } });

before(async () => {
  const role = await db.role.create({ data: { key: "r", name: "r", permissions: "[]", permVersion: 2 } });
  await db.user.create({ data: { id: "u", email: "u@x.test", name: "u", passwordHash: "h", roleId: role.id } });
  token = await signSessionToken({ userId: "u" });
});
beforeEach(() => db.user.update({ where: { id: "u" }, data: { railOrder: "[]", railMore: null } }));

/** 页面布局读到的顺序与收纳 */
const load = async () => {
  const user = (await getCurrentUser())!;
  return [user.railOrder, (await getRailData(user, new Set())).more];
};

describe("saveRailLayout", () => {
  it("顺序与收纳一起保存，重新读取得到同样的值；空数组与未设置不混淆", async () => {
    assert.deepEqual(await load(), [[], null]);
    for (const more of [["crm", "@workflows"], [], null]) {
      assert.ok((await saveRailLayout({ order: ["crm", "@inbox"], more })).ok);
      assert.deepEqual(await load(), [["crm", "@inbox"], more]);
    }
    assert.equal((await row()).railMore, null);
  });

  it("消息、「更多」与不合法的数据被拒绝，顺序也不改", async () => {
    await saveRailLayout({ order: ["@work"], more: ["crm"] });
    const saved = await row();
    for (const more of [["@messages"], ["crm", "@more"], ["有 空格"], undefined, "crm"]) {
      const res = await saveRailLayout({ order: ["@inbox"], more: more as string[] });
      assert.equal(res.ok, false, JSON.stringify(more));
    }
    assert.equal((await saveRailLayout({ order: ["有 空格"], more: [] })).ok, false);
    assert.deepEqual(await row(), saved);
  });
});
