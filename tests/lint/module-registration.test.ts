// 新增业务模块时要改的清单分散在十来个文件里，漏一处通常不报错，只是某个入口少了东西。这里逐项对账；做法见 .agents/skills/oa-module-development/SKILL.md
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { parentRoutes } from "@/components/mobile/route-parent";
import { Prisma } from "@/generated/prisma/client";
import { AI_ACTION_DOMAINS } from "@/lib/ai/actions/catalog";
import { STUDIO_MODULES } from "@/lib/ai/studio/center-shared";
import { AUDIT_ENTITY_LABELS } from "@/lib/audit-labels";
import { SCOPE_MODULES } from "@/lib/auth/data-scope";
import { NAV_MODULES } from "@/lib/nav";
import { ALL_PERMISSIONS, MODULES, PERMISSION_GROUPS } from "@/lib/permissions";
import { ROLE_TEMPLATES } from "@/lib/setup/defaults";
import { MODEL_ACCESS } from "@/lib/workflow/sql/oa-tables";

const APP_DIR = "src/app/(app)";

/** 有意不登记的模块与原因。模块后来登记了，或模块已删除，这里也要跟着删，否则测试失败 */
const WITHOUT = {
  nav: { docs: "左侧栏有单独的云文档入口", orca: "扩展插件，入口单独判断", workflow: "左侧栏有单独的工作流入口" },
  scope: { docs: "按空间成员授权", finance: "没有按人划分的数据", orca: "按 Bot 与项目授权", workflow: "按流程成员授权" },
  ai: { erp: "没有 AI 动作", finance: "没有 AI 动作", wms: "没有 AI 动作", tms: "没有 AI 动作", orca: "经 Bot 会话操作" },
  layout: { orca: "页面自行判断插件是否启用与权限", workflow: "页面自行判断流程权限" },
  role: { workflow: "不随岗位发放，由管理员单独授权" },
} satisfies Record<string, Record<string, string>>;

/** 不属于任何业务模块的页面目录 */
const SHELL_DIRS = ["app-disabled", "contacts", "forbidden", "inbox", "me", "messages", "settings", "studio", "work"];
/** 目录名与模块 key 不同的 */
const DIR_OF: Record<string, string> = { workflow: "workflows" };
/** 不进收件箱模块筛选的 AI 动作域 */
const STUDIO_EXEMPT = ["plan"];

type Registry = {
  modules: string[];
  groups: { app: string | null; items: string[] }[];
  nav: { key: string; href: string; perm: string; items: { href: string; perm?: string }[] }[];
  permissions: string[];
  scope: string[];
  aiDomains: string[];
  studioDomains: string[];
  /** 出厂岗位（不含超级管理员）里出现过的权限点 */
  rolePermissions: string[];
  pageDirs: string[];
  hasPage: (href: string) => boolean;
  /** 模块 key → layout.tsx 源码，没有该文件时为 null */
  layout: (module: string) => string | null;
  /** 手机端返回时可接受的上一级 */
  parents: (href: string) => string[];
  entryIcons: string[];
  without: Record<"nav" | "scope" | "ai" | "layout" | "role", Record<string, string>>;
};

function registrationProblems(r: Registry): string[] {
  const out: string[] = [];
  /** keys 与模块清单双向对账：每个模块要么登记、要么写明原因，登记表里也不能有不存在的模块 */
  const reconcile = (where: string, keys: string[], exempt: Record<string, string>, extra: string[] = []) => {
    for (const m of r.modules) {
      if (keys.includes(m) === m in exempt) out.push(keys.includes(m) ? `${where}：${m} 已登记，删掉豁免` : `${where}：缺少模块 ${m}`);
    }
    for (const k of [...keys, ...Object.keys(exempt)]) if (!r.modules.includes(k) && !extra.includes(k)) out.push(`${where}：${k} 不是已登记的模块`);
  };
  const groupKeys = r.groups.flatMap((g) => g.app ?? []);
  reconcile("权限点 PERMISSION_GROUPS", groupKeys, {});
  for (const g of r.groups) {
    if (!g.app) continue;
    if (!g.items.includes(`${g.app}:view`)) out.push(`权限点 PERMISSION_GROUPS：${g.app} 缺少 ${g.app}:view`);
    for (const p of g.items) if (!p.startsWith(`${g.app}:`)) out.push(`权限点 PERMISSION_GROUPS：${p} 不属于模块 ${g.app}`);
  }
  reconcile("导航 NAV_MODULES", r.nav.map((n) => n.key), r.without.nav);
  reconcile("数据范围 SCOPE_MODULES", r.scope, r.without.scope);
  reconcile("出厂岗位 ROLE_TEMPLATES", r.modules.filter((m) => r.rolePermissions.includes(`${m}:view`)), r.without.role);
  reconcile("页面入口权限 layout.tsx", r.modules.filter((m) => r.layout(m)?.includes(`requirePermission("${m}:view")`)), r.without.layout);
  // AI 动作域里除了业务模块，还有消息、日程等跨模块的域
  reconcile("AI 动作域 AI_ACTION_DOMAINS", r.aiDomains.filter((d) => r.modules.includes(d)), r.without.ai);
  for (const d of r.aiDomains) if (!r.studioDomains.includes(d) && !STUDIO_EXEMPT.includes(d)) out.push(`AI 收件箱 STUDIO_MODULES：缺少动作域 ${d}`);
  for (const d of r.studioDomains) if (!r.aiDomains.includes(d)) out.push(`AI 收件箱 STUDIO_MODULES：${d} 不是已登记的动作域`);

  const dirs = [...SHELL_DIRS, ...r.modules.map((m) => DIR_OF[m] ?? m)];
  for (const d of r.pageDirs) if (!dirs.includes(d)) out.push(`页面目录 ${APP_DIR}/${d}：没有对应的模块`);
  for (const d of dirs) if (!r.pageDirs.includes(d)) out.push(`页面目录 ${APP_DIR}/${d}：不存在`);

  const subPages = r.nav.flatMap((n) => n.items.filter((i) => i.href !== n.href).map((i) => i.href));
  for (const n of r.nav) {
    for (const i of [n, ...n.items]) {
      if (i.perm && !r.permissions.includes(i.perm)) out.push(`导航 ${i.href}：权限点 ${i.perm} 不存在`);
      if (!r.hasPage(i.href)) out.push(`导航 ${i.href}：没有页面`);
      if (i.href !== n.href && !r.parents(i.href).includes(n.href)) out.push(`手机返回 route-parent.ts：${i.href} 退不回 ${n.href}`);
    }
  }
  for (const href of subPages) if (!r.entryIcons.includes(href)) out.push(`手机入口图标 module-entries.tsx：缺少 ${href}`);
  for (const href of r.entryIcons) if (!subPages.includes(href)) out.push(`手机入口图标 module-entries.tsx：${href} 不在导航里`);
  return out;
}

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
const registry: Registry = {
  modules: MODULES.map((m) => m.key),
  groups: PERMISSION_GROUPS.map((g) => ({ app: g.app, items: g.items.map((i) => i.key) })),
  nav: NAV_MODULES,
  permissions: ALL_PERMISSIONS,
  scope: SCOPE_MODULES.map((m) => m.key),
  aiDomains: AI_ACTION_DOMAINS.map((d) => d.key),
  studioDomains: STUDIO_MODULES.flatMap((m) => [...m.domains]),
  rolePermissions: ROLE_TEMPLATES.flatMap((t) => t.permissions),
  pageDirs: fs.readdirSync(APP_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
  hasPage: (href) => fs.existsSync(`${APP_DIR}${href}/page.tsx`),
  layout: (m) => read(`${APP_DIR}/${DIR_OF[m] ?? m}/layout.tsx`),
  parents: (href) => parentRoutes(href) ?? [],
  entryIcons: [...read("src/components/mobile/module-entries.tsx")!.matchAll(/^\s+"(\/[^"]+)":/gm)].map((m) => m[1]),
  without: WITHOUT,
};

test("每个业务模块在权限、导航、数据范围、岗位、页面、手机端与 AI 清单里都已登记，也没有多余的键", () => {
  assert.deepEqual(registrationProblems(registry), [], "补上登记；有意不登记的写进本文件的 WITHOUT 并说明原因");
});

test("对账能发现漏登与孤立键", () => {
  const problems = (patch: Partial<Registry>) => registrationProblems({ ...registry, ...patch });
  // 只在 MODULES 里加了模块：其余清单逐项报缺
  const added = problems({ modules: [...registry.modules, "hr"] }).join("\n");
  for (const where of ["PERMISSION_GROUPS", "NAV_MODULES", "SCOPE_MODULES", "ROLE_TEMPLATES", "layout.tsx", "AI_ACTION_DOMAINS"]) assert.match(added, new RegExp(`${where}：缺少模块 hr`));
  assert.match(added, /\(app\)\/hr：不存在/);
  // 删掉一项登记
  assert.deepEqual(problems({ scope: registry.scope.filter((k) => k !== "crm") }), ["数据范围 SCOPE_MODULES：缺少模块 crm"]);
  assert.deepEqual(problems({ entryIcons: registry.entryIcons.filter((h) => h !== "/crm/customers") }), ["手机入口图标 module-entries.tsx：缺少 /crm/customers"]);
  assert.deepEqual(problems({ studioDomains: registry.studioDomains.filter((d) => d !== "crm") }), ["AI 收件箱 STUDIO_MODULES：缺少动作域 crm"]);
  // 孤立键与过期的豁免
  assert.deepEqual(problems({ scope: [...registry.scope, "hr"] }), ["数据范围 SCOPE_MODULES：hr 不是已登记的模块"]);
  assert.deepEqual(problems({ scope: [...registry.scope, "docs"] }), ["数据范围 SCOPE_MODULES：docs 已登记，删掉豁免"]);
  assert.deepEqual(problems({ pageDirs: [...registry.pageDirs, "hr"] }), ["页面目录 src/app/(app)/hr：没有对应的模块"]);
  const crm = registry.nav.find((n) => n.key === "crm")!;
  const nav = [...registry.nav.filter((n) => n !== crm), { ...crm, items: [...crm.items, { href: "/crm/nope", perm: "crm:edit" }] }];
  assert.deepEqual(problems({ nav }), ["导航 /crm/nope：权限点 crm:edit 不存在", "导航 /crm/nope：没有页面", "手机入口图标 module-entries.tsx：缺少 /crm/nope"]);
});

// ───────────── 审计对象类型 ─────────────

/** 写审计的函数里，对象类型在第几个参数；audit(tx, { entityType }) 单独处理 */
const ENTITY_ARG: Record<string, number> = { recordOrcaDeniedAudit: 2, assertCanManageTargetProject: 3 };
/** 内部记账用，审计页不显示（INTERNAL_AUDIT_ENTITY_TYPES） */
const INTERNAL_AUDIT = ["task_assignee", "orca_bot_rename"];

/** 源码里写进审计日志的全部对象类型；常量按名字解析，解析不出的跳过（转发参数的包装函数已列在 ENTITY_ARG） */
function auditedTypes(sources: { name: string; text: string }[]): Set<string> {
  const files = sources.filter((s) => /\baudit\(|recordOrcaDeniedAudit|assertCanManageTargetProject/.test(s.text)).map((s) => ts.createSourceFile(s.name, s.text, ts.ScriptTarget.Latest));
  const consts = new Map<string, string>();
  for (const s of sources) for (const m of s.text.matchAll(/\bconst (\w+) = "(\w+)"/g)) consts.set(m[1], m[2]);
  const out = new Set<string>();
  const collect = (e: ts.Expression | undefined) => {
    if (!e) return;
    if (ts.isStringLiteral(e)) out.add(e.text);
    else if (ts.isIdentifier(e) && consts.has(e.text)) out.add(consts.get(e.text)!);
    else if (ts.isConditionalExpression(e)) [e.whenTrue, e.whenFalse].forEach(collect);
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const arg = node.arguments[1];
      if (name === "audit" && arg && ts.isObjectLiteralExpression(arg)) {
        for (const p of arg.properties) if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "entityType") collect(p.initializer);
      } else if (name in ENTITY_ARG) collect(node.arguments[ENTITY_ARG[name]]);
    }
    ts.forEachChild(node, visit);
  };
  files.forEach(visit);
  return out;
}

const auditProblems = (used: Set<string>, labels: string[]) => [
  ...[...used].filter((t) => !labels.includes(t) && !INTERNAL_AUDIT.includes(t)).map((t) => `缺少 ${t}`),
  ...labels.filter((t) => !used.has(t)).map((t) => `${t} 没有代码写入`),
];

test("写进审计日志的对象类型都有中文名，也没有用不到的中文名", () => {
  const sources = fs.readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !/^generated/.test(f)).map((name) => ({ name, text: fs.readFileSync(`src/${name}`, "utf8") }));
  assert.deepEqual(auditProblems(auditedTypes(sources), Object.keys(AUDIT_ENTITY_LABELS)), [], "在 src/lib/audit-labels.ts 的 AUDIT_ENTITY_LABELS 里补上或删掉");
});

test("审计对账能发现漏登与孤立键", () => {
  const source = `const HR = "hr_leave";
    await audit(tx, { entityType: "hr_staff", entityId: id, action: "created" });
    await audit(tx, { entityType: kind === "a" ? HR : "hr_post", entityId: id, action: "created" });
    await recordOrcaDeniedAudit(client, user, "hr_guard", id, "拒绝");
    const cast = <T>(v: unknown) => v as T;
    const row = { entityType: "不是审计", entityId: id };`;
  assert.deepEqual(auditProblems(auditedTypes([{ name: "hr.ts", text: source }]), ["hr_staff", "hr_old"]), ["缺少 hr_leave", "缺少 hr_post", "缺少 hr_guard", "hr_old 没有代码写入"]);
});

// ───────────── 数据表归类 ─────────────

const modelProblems = (models: string[], classified: string[]) => [
  ...models.filter((m) => !classified.includes(m)).map((m) => `缺少 ${m}`),
  ...classified.filter((m) => !models.includes(m)).map((m) => `${m} 不在 schema 里`),
];

test("每张数据表都在工作流 SQL 的 oa-tables.ts 里归类", () => {
  assert.deepEqual(modelProblems(Object.keys(Prisma.ModelName), Object.keys(MODEL_ACCESS)), []);
  assert.deepEqual(modelProblems(["Customer", "HrStaff"], ["Customer", "HrOld"]), ["缺少 HrStaff", "HrOld 不在 schema 里"]);
});
