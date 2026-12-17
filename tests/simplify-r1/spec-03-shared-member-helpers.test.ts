// OA 简化第一轮 #03「PMS 借用的 CRM 通用代码挪到公共位置」（.scratch/oa-simplify-r1/issues/03-shared-member-helpers.md）：
// 成员选项类型与活跃成员查询、行内编辑组件、视图切换、输入校验工具从 CRM 目录挪到公共位置；PMS 不再从 CRM 目录导入任何东西，
// CRM 也改从公共位置导入，CRM 目录里不留副本或转出口；行为不变。
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { db } from "@/lib/db";
import { exists, importsMatching, loadModule, read, sourceFiles } from "./support";

type MembersApi = { getActiveUsers(): Promise<{ id: string; name: string; avatarColor: string }[]> };
type ValidateApi = {
  parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T>;
  pickProvided<T extends object>(data: T, input: object): Partial<T>;
};
type ViewSwitchApi = {
  ViewSwitch: unknown;
  hrefWith(pathname: string, sp: Record<string, string | string[] | undefined>, patch: Record<string, string | null>): string;
};
type InlineEditApi = { InlineText: unknown; InlineSelect: unknown; InlineDate: unknown };

const TODO = { todo: "#03 PMS 借用的 CRM 通用代码挪到公共位置" };
const PMS_DIRS = ["src/app/(app)/pms", "src/components/pms", "src/lib/pms"];
const CRM_DIRS = ["src/app/(app)/crm", "src/components/crm", "src/lib/crm"];
const MOVED = ["UserOption", "getActiveUsers", "InlineText", "InlineSelect", "InlineDate", "InlineOption", "ViewSwitch", "hrefWith", "parseInput", "pickProvided"];

describe("#03 PMS 借用的 CRM 通用代码挪到公共位置", () => {
  it("PMS 的页面、组件和服务不从 CRM 目录导入任何东西", TODO, () => {
    assert.deepEqual(importsMatching(PMS_DIRS, /^@\/(lib|components)\/crm(\/|$)/), []);
  });

  it("通用代码只在公共位置有一份：CRM 目录里没有这些定义，也不转出口", TODO, () => {
    for (const f of ["src/components/crm/inline.tsx", "src/components/crm/view-switch.tsx", "src/lib/crm/validate.ts"]) assert.equal(exists(f), false, f);
    const names = MOVED.join("|");
    const definition = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:type|interface|function|const|let|var|class)\\s+(?:${names})\\b`, "m");
    const reexport = new RegExp(`export\\s+(?:type\\s+)?\\{[^}]*\\b(?:${names})\\b[^}]*\\}`);
    const bad = CRM_DIRS.flatMap((d) => sourceFiles(d)).filter((f) => definition.test(read(f)) || reexport.test(read(f)));
    assert.deepEqual(bad, []);
  });

  it("活跃成员查询在 @/lib/members：只列在职的真人成员，按加入先后排序，只带 id、名字和头像色", TODO, async () => {
    const { getActiveUsers } = await loadModule<MembersApi>("@/lib/members", ["getActiveUsers"]);
    const role = await db.role.create({ data: { key: "staff", name: "员工" } });
    const add = (name: string, createdAt: string, extra: { active?: boolean; isBot?: boolean } = {}) =>
      db.user.create({ data: { email: `${name}@simplify.test`, name, passwordHash: "h", roleId: role.id, createdAt: new Date(createdAt), ...extra } });
    await add("后加入", "2026-02-01T00:00:00Z");
    await add("已离职", "2026-01-15T00:00:00Z", { active: false });
    await add("机器人", "2026-01-10T00:00:00Z", { isBot: true });
    await add("先加入", "2026-01-01T00:00:00Z");
    const rows = await getActiveUsers();
    assert.deepEqual(
      rows.map((u) => u.name),
      ["先加入", "后加入"],
    );
    assert.deepEqual(Object.keys(rows[0]).sort(), ["avatarColor", "id", "name"]);
  });

  it("输入校验工具在 @/lib/validate，行为不变", TODO, async () => {
    const { parseInput, pickProvided } = await loadModule<ValidateApi>("@/lib/validate", ["parseInput", "pickProvided"]);
    const schema = z.object({ name: z.string().min(1, "名称不能为空"), size: z.number().optional() });
    assert.deepEqual(parseInput(schema, { name: "甲" }), { name: "甲" });
    assert.throws(() => parseInput(schema, { name: "" }), { message: "名称不能为空" });
    assert.throws(() => parseInput(schema, { name: 1 }), { message: "输入数据不合法" });
    assert.deepEqual(pickProvided({ name: "甲", size: 2, note: "x" }, { name: "乙", size: undefined }), { name: "甲", size: 2 });
  });

  it("视图切换在 @/components/ui/view-switch：hrefWith 照旧保留其他查询参数、按补丁改写", TODO, async () => {
    const { hrefWith } = await loadModule<ViewSwitchApi>("@/components/ui/view-switch", ["ViewSwitch", "hrefWith"]);
    assert.equal(hrefWith("/pms", { view: "board", q: "x", empty: "", multi: ["a", "b"] }, { view: "list", q: null }), "/pms?view=list");
    assert.equal(hrefWith("/pms/projects/1", { tab: "tasks" }, { view: "board" }), "/pms/projects/1?tab=tasks&view=board");
    assert.equal(hrefWith("/pms", {}, {}), "/pms");
  });

  it("行内编辑组件在 @/components/ui/inline-edit", TODO, async () => {
    await loadModule<InlineEditApi>("@/components/ui/inline-edit", ["InlineText", "InlineSelect", "InlineDate"]);
  });
});
