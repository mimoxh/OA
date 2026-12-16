import path from "node:path";
import test from "node:test";
import { RuleTester } from "eslint";
import type { Rule } from "eslint";
import oaPlugin from "../../eslint-rules/index.mjs";
import nextTs from "eslint-config-next/typescript";

const tsParser = nextTs.find((config) => config.languageOptions?.parser)?.languageOptions?.parser;

const tester = new RuleTester({
  plugins: { oa: oaPlugin },
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: "module",
  },
});

const tsTester = new RuleTester({
  plugins: { oa: oaPlugin },
  languageOptions: {
    parser: tsParser,
    ecmaVersion: 2022,
    sourceType: "module",
  },
});

test("oa/exemption-format", () => {
  tester.run("exemption-format", oaPlugin.rules["exemption-format"] as Rule.RuleModule, {
    valid: [
      {
        code: "// eslint-disable-next-line no-restricted-imports -- existing import seam; expires 2099-01-01; approved-by: Alice\nconst value = 1;",
      },
      {
        code: "/* eslint-disable oa/exemption-format, no-restricted-syntax -- temporary generated-code seam; expires 2099-01-01; approved-by: Bob */\nconst value = 1;",
      },
      {
        code: "// eslint-disable-next-line no-console\nconsole.log(value);",
      },
      {
        code: "/* eslint-disable */\nconst value = 1;",
        filename: "scripts/example.ts",
      },
    ],
    invalid: [
      {
        code: "// eslint-disable-next-line no-restricted-imports -- existing import seam; expires 2099-01-01\nconst value = 1;",
        errors: [{ messageId: "exemptionFormat" }],
      },
      {
        code: "// eslint-disable-next-line oa/exemption-format -- old exemption; expires 2020-01-01; approved-by: Alice\nconst value = 1;",
        errors: [{ messageId: "exemptionFormat" }],
      },
      {
        code: "// eslint-disable-next-line no-restricted-syntax -- agent self-approval; expires 2099-01-01; approved-by: Devin\nconst value = 1;",
        errors: [{ messageId: "exemptionFormat" }],
      },
      {
        code: "/* eslint-disable */\nconst value = 1;",
        filename: "src/example.ts",
        errors: [{ messageId: "exemptionFormat" }],
      },
      {
        code: "// eslint-disable-next-line\nconst value = 1;",
        filename: "tests/example.ts",
        errors: [{ messageId: "exemptionFormat" }],
      },
    ],
  });
});

test("oa/orca-live-rows", () => {
  tester.run("orca-live-rows", oaPlugin.rules["orca-live-rows"] as Rule.RuleModule, {
    valid: [
      {
        code: "client.orcaHostSetup.findMany({ where: { removedAt: null, projectId } });",
      },
      {
        code: "tx.orcaWorktree.count({ where: { AND: [{ removedAt: null }, { instanceId }] } });",
      },
      {
        code: "this.client.orcaAutomation.aggregate({ where: { removedAt: { not: null } } });",
      },
      {
        code: "client.orcaProject.findMany({ where: { id } });",
      },
      {
        code: "client.orcaHostSetup.findMany({ where: { removedAt: null, ...(projectId ? { projectId } : { legacyRepoId }) } });",
      },
      // 显式读取已移除的行：只认 removed-rows 导出的入口（相对路径、别名路径、改名导入都算）
      {
        code: 'import { includingRemovedOrcaRows } from "./v3/removed-rows";\nasync function load(id) { return client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id }), select: { id: true } }); }',
      },
      {
        code: 'import { includingRemovedOrcaRows as all } from "@/lib/orca/v3/removed-rows";\ntx.orcaWorktree.findFirst({ where: all({ workspaceKey }) });',
      },
    ],
    invalid: [
      {
        code: "client.orcaHostSetup.findUnique({ where: { id } });",
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        code: "client.orcaAutomation.findMany(query);",
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        code: "client.orcaWorktree.findMany({ where });",
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        code: "tx.orcaHostSetup.groupBy({ by: ['projectId'], where: { AND: [{ projectId }] } });",
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        code: "tx.orcaAutomation.count();",
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        // Prisma 忽略 undefined 条件：等于没写
        code: "client.orcaHostSetup.findUnique({ where: { id, removedAt: undefined } });",
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        code: "function includingRemovedOrcaRows(where) { return where; }\nclient.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id }) });",
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        code: 'import { includingRemovedOrcaRows } from "./helpers";\nclient.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id }) });',
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        code: 'import { somethingElse } from "./v3/removed-rows";\nclient.orcaHostSetup.findUnique({ where: somethingElse({ id }) });',
        errors: [{ messageId: "missingRemovedAt" }],
      },
      {
        // 入口只包 where：包住整个参数不算
        code: 'import { includingRemovedOrcaRows } from "./v3/removed-rows";\nclient.orcaHostSetup.findUnique(includingRemovedOrcaRows({ where: { id } }));',
        errors: [{ messageId: "missingRemovedAt" }],
      },
    ],
  });
});

test("oa/orca-run-writes", () => {
  tester.run("orca-run-writes", oaPlugin.rules["orca-run-writes"] as Rule.RuleModule, {
    valid: [
      { code: "orcaRunWrites(tx).update({ where: { id }, data });" },
      { code: "client.taskOrcaRun.findUnique({ where: { id } });" },
      { code: "client.taskOrcaEvent.create({ data });" },
    ],
    invalid: [
      { code: "client.taskOrcaRun.update({ where: { id }, data });", errors: [{ messageId: "rawRunWrite" }] },
      { code: "await tx.taskOrcaRun.updateMany({ where, data });", errors: [{ messageId: "rawRunWrite" }] },
      { code: "this.db.taskOrcaRun['deleteMany']({ where });", errors: [{ messageId: "rawRunWrite" }] },
    ],
  });
});

test("oa/orca-session-source", () => {
  tsTester.run("orca-session-source", oaPlugin.rules["orca-session-source"] as Rule.RuleModule, {
    valid: [
      { code: "client.orcaSession.findFirst({ where: { orcaSessionId, botId } });" },
      { code: "client.orcaSession.findFirst({ where: { orcaSessionId, OR: botHomeSources(bot) } });" },
      { code: "client.orcaSession.findFirst({ where: { orcaSessionId, OR: [...(instanceId ? [{ instanceId }] : []), { hostId }] } });" },
      { code: "client.orcaSession.findMany({ where: { orcaSessionId: { in: ids } }, select: { id: true, instanceId: true, host: { select: { nodeId: true } } } });" },
      { code: "function acl() { return { instanceId: true, host: true } as const; }\nclient.orcaSession.findMany({ where: { orcaSessionId }, select: { id: true, ...acl() } });" },
      { code: "client.orcaSession.findMany({ where: { sharedProjectId } });" },
      { code: "client.orcaWorker.findMany({ where: { orcaSessionId } });" },
    ],
    invalid: [
      { code: "client.orcaSession.findFirst({ where: { orcaSessionId: chatOrcaId }, select: { id: true } });", errors: [{ messageId: "unscopedSessionId" }] },
      { code: "client.orcaSession.findMany({ where: { orcaSessionId: { in: ids } }, select: { orcaSessionId: true, hostId: true, botId: true } });", errors: [{ messageId: "unscopedSessionId" }] },
      { code: "client.orcaSession.findMany({ where: { OR: [{ id }, { orcaSessionId }] } });", errors: [{ messageId: "unscopedSessionId" }] },
      { code: "client.orcaSession.findMany({ where: { orcaSessionId, OR: [{ hostId }, { state }] } });", errors: [{ messageId: "unscopedSessionId" }] },
      { code: "client.orcaSession.updateMany({ where: { orcaSessionId }, data });", errors: [{ messageId: "unscopedSessionId" }] },
    ],
  });
});

test("oa/no-brand-cast", () => {
  tsTester.run("no-brand-cast", oaPlugin.rules["no-brand-cast"] as Rule.RuleModule, {
    valid: [
      {
        code: "const tx = value as DbClient;",
        filename: "src/example.ts",
      },
      {
        code: "const tx = value as OrcaWriteTx;",
        filename: "src/lib/orca/v3/tx.ts",
      },
      {
        code: "const id = value as VisibleBotId;",
        filename: "tests/example.ts",
      },
      {
        code: "const id = value as VisibleBotId;",
        filename: "src/lib/orca/visible-bot-shared.ts",
      },
      {
        code: "const ids = new Set(list) as VisibleBotIds;",
        filename: "src/lib/orca/ownership.ts",
      },
    ],
    invalid: [
      {
        code: "const tx = value as OrcaWriteTx;",
        filename: "src/example.ts",
        errors: [{ messageId: "noBrandCast" }],
      },
      {
        code: "const id = value as VisibleBotId | null;",
        filename: "src/example.ts",
        errors: [{ messageId: "noBrandCast" }],
      },
      {
        // 每个品牌只认自己的生产者文件
        code: "const id = value as VisibleBotId;",
        filename: "src/lib/orca/ownership.ts",
        errors: [{ messageId: "noBrandCast" }],
      },
      {
        code: "const ids = new Set([botId]) as unknown as VisibleBotIds;",
        filename: "src/lib/orca/bot-model.ts",
        errors: [{ messageId: "noBrandCast" }],
      },
      {
        code: "const row = value as { kind: string; botId?: VisibleBotId | null };",
        filename: "src/components/example.tsx",
        errors: [{ messageId: "noBrandCast" }],
      },
      {
        code: "const name = <VisibleBotName>value;",
        filename: "src/example.ts",
        errors: [{ messageId: "noBrandCast" }],
      },
    ],
  });
});

test("oa/visible-bot-fields", () => {
  tsTester.run("visible-bot-fields", oaPlugin.rules["visible-bot-fields"] as Rule.RuleModule, {
    valid: [
      { code: "export type RowDTO = { botId: VisibleBotId | null; botName: VisibleBotName | null; leadBotId?: VisibleBotId };" },
      { code: "export type RowDTO = { bot: { id: VisibleBotId; name: VisibleBotName }; bots: { id: VisibleBotId; roleTag: string }[] };" },
      // 管理端保留的 Orca 原始 id、非 DTO 的数据库行 / 输入类型不在约束内
      { code: "export type RowDTO = { orcaBotId: string };" },
      { code: "type MountRow = { botId: string; bot: { id: string; name: string } };" },
    ],
    invalid: [
      {
        code: "export type RowDTO = { botId: string; botName: string | null };",
        errors: [{ messageId: "plainBotField" }, { messageId: "plainBotField" }],
      },
      {
        code: "export interface RunDTO { run: { assignedBotId?: string } }",
        errors: [{ messageId: "plainBotField" }],
      },
      {
        code: "export type RunDTO = { assignedBot: { id: string; name: string } | null; bots: { id: string }[] };",
        errors: [{ messageId: "plainBotField" }, { messageId: "plainBotField" }, { messageId: "plainBotField" }],
      },
    ],
  });
});

// 导入解析到仓库里的真实模块：历史错误（49dac83 引入、7d31ca6 修复）原样作为反例
const repoFile = (file: string) => path.resolve(__dirname, "../..", file);

test("oa/client-boundary", () => {
  tsTester.run("client-boundary", oaPlugin.rules["client-boundary"] as Rule.RuleModule, {
    valid: [
      {
        code: '"use client";\nimport { ORCA_PROJECT_BOTS_EVENT } from "@/lib/orca/project-bot-members-shared";',
        filename: repoFile("src/components/pms/project-bot-members-live.tsx"),
      },
      // 类型会被擦除；"use server" 模块在浏览器里只是引用
      {
        code: '"use client";\nimport type { ProjectBotMemberDTO } from "@/lib/orca/project-bot-members";\nimport { type DbClient } from "@/lib/db";\nexport type { Tx } from "@/lib/db";',
        filename: repoFile("src/components/example.tsx"),
      },
      {
        code: '"use client";\nimport { addProjectBotMemberAction } from "@/app/(app)/orca/actions";',
        filename: repoFile("src/components/example.tsx"),
      },
      { code: '"use client";\nconst url = process.env.NEXT_PUBLIC_URL ?? process.env.NODE_ENV;', filename: repoFile("src/components/example.tsx") },
      // 没有 "use client" 的组件可能是服务端组件：由引用它的客户端文件报错
      { code: 'import { db } from "@/lib/db";', filename: repoFile("src/components/example.tsx") },
      { code: 'import type { BotRoleTag } from "./types";\nimport { z } from "zod";', filename: repoFile("src/lib/orca/example-shared.ts") },
    ],
    invalid: [
      {
        code: '"use client";\nimport { useEffect } from "react";\nimport { ORCA_PROJECT_BOTS_EVENT } from "@/lib/orca/project-bot-members";',
        filename: repoFile("src/components/pms/project-bot-members-live.tsx"),
        errors: [{ message: /src\/lib\/orca\/project-bot-members\.ts → .*src\/lib\/orca\/project-bot-members-shared\.ts/, line: 3 }],
      },
      {
        // next build 放行、但会把 crypto polyfill 打进浏览器包的写法
        code: '"use client";\nimport { docTextHash } from "@/lib/docs/patch";',
        filename: repoFile("src/components/example.tsx"),
        errors: [{ messageId: "serverImport" }],
      },
      {
        code: '"use client";\nexport { db } from "../lib/db";\nconst load = () => import("@/lib/db");',
        filename: repoFile("src/components/example.tsx"),
        errors: [{ messageId: "serverImport", line: 2 }, { messageId: "serverImport", line: 3 }],
      },
      {
        // 混着类型一起导入的值仍然会执行
        code: '"use client";\nimport { db, type DbClient } from "@/lib/db";',
        filename: repoFile("src/components/example.tsx"),
        errors: [{ messageId: "serverImport" }],
      },
      {
        code: 'import "server-only";\nimport { createHash } from "node:crypto";\nimport { db } from "@/lib/db";\nexport const secret = process.env.AUTH_SECRET;',
        filename: repoFile("src/lib/orca/example-shared.ts"),
        errors: [
          { messageId: "directServerImport", line: 1 },
          { messageId: "directServerImport", line: 2 },
          { messageId: "serverImport", line: 3 },
          { messageId: "directServerImport", line: 4 },
        ],
      },
    ],
  });
});

test("oa/server-only-marker", () => {
  tsTester.run("server-only-marker", oaPlugin.rules["server-only-marker"] as Rule.RuleModule, {
    valid: [
      { code: 'import "server-only";\nimport { createHash } from "node:crypto";', filename: repoFile("src/lib/example.ts") },
      { code: 'import type { PrismaClient } from "@/generated/prisma/client";\nimport { z } from "zod";', filename: repoFile("src/lib/example.ts") },
      // 经由 db 等已标注模块间接成为服务端模块：构建期沿导入链拦截，不必重复标注
      { code: 'import { db } from "@/lib/db";', filename: repoFile("src/lib/example.ts") },
      { code: '"use server";\nimport { cookies } from "next/headers";', filename: repoFile("src/lib/example.ts") },
      { code: 'import assert from "node:assert/strict";', filename: repoFile("src/lib/example.test.ts") },
    ],
    invalid: [
      {
        code: '/** 说明 */\nimport { createHash } from "node:crypto";',
        output: '/** 说明 */\nimport "server-only";\nimport { createHash } from "node:crypto";',
        filename: repoFile("src/lib/example.ts"),
        errors: [{ messageId: "missingMarker" }],
      },
      {
        code: "export const url = process.env.LIVEKIT_URL;",
        output: 'import "server-only";\nexport const url = process.env.LIVEKIT_URL;',
        filename: repoFile("src/lib/example.ts"),
        errors: [{ messageId: "missingMarker" }],
      },
      {
        code: "export function read(env = process.env) { return env.SECRET; }",
        output: 'import "server-only";\nexport function read(env = process.env) { return env.SECRET; }',
        filename: repoFile("src/lib/example.ts"),
        errors: [{ messageId: "missingMarker" }],
      },
    ],
  });
});

test("oa/no-fixed-sleep", () => {
  const errors = [{ messageId: "fixedSleep" }];
  tsTester.run("no-fixed-sleep", oaPlugin.rules["no-fixed-sleep"] as Rule.RuleModule, {
    valid: [
      { code: 'await waitUntil(() => posts.length === 2, "两次续租");' },
      { code: "await new Promise((r) => setImmediate(r));" },
      // 超时兜底只让失败快速报出，不是在等固定时间
      { code: "await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))]);" },
      { code: "await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('timeout')), 5000); socket.once('open', () => { clearTimeout(timer); resolve(); }); });" },
      { code: "const timer = setTimeout(() => child.kill(), 120_000);" },
      { code: 'import { setImmediate } from "node:timers/promises";' },
    ],
    invalid: [
      { code: "await new Promise((r) => setTimeout(r, 40));", errors },
      { code: "await new Promise<void>((resolve) => { setTimeout(resolve, 40); });", errors },
      { code: "await new Promise<void>((resolve) => setTimeout(() => resolve(), 40));", errors },
      { code: "await new Promise(function (done) { globalThis.setTimeout(() => { done(null); }, 40); });", errors },
      { code: "const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));", errors },
      { code: 'import { setTimeout as sleep } from "node:timers/promises";', errors },
      { code: 'import timers from "timers/promises";', errors },
    ],
  });
});

test("oa/no-wall-clock-bound", () => {
  const errors = [{ messageId: "wallClockBound" }];
  tsTester.run("no-wall-clock-bound", oaPlugin.rules["no-wall-clock-bound"] as Rule.RuleModule, {
    valid: [
      { code: 'await assertLinearTime("splitDocLinks", splitDocLinks, (n) => "/docs/a ".repeat(n), 20000);' },
      // 时间戳与当前时刻比较、只记录耗时，都不是耗时上限
      { code: "assert.ok(Date.parse(undo.until) > Date.now());" },
      { code: "const deadline = Date.now() + timeoutMs; while (Date.now() <= deadline) await nextTurn();" },
      { code: "const elapsed = Date.now() - startedAt; console.log(`${elapsed}ms`);" },
      { code: "runs.push(performance.now() - t0);" },
      { code: "const age = now.getTime() - createdAt.getTime(); assert.ok(age < 1000);" },
    ],
    invalid: [
      { code: "assert.ok(Date.now() - t < 200);", errors },
      { code: "assert.ok(performance.now() - started < 2000, `耗时 ${Math.round(performance.now() - started)}ms`);", errors },
      { code: "assert.ok(globalThis.performance.now() - started <= 50);", errors },
      { code: "const elapsed = Date.now() - startedAt; assert.ok(elapsed < 1000);", errors },
      { code: "let best = Infinity; best = Math.min(best, performance.now() - started); assert.ok(best < 100);", errors },
      { code: "expect(1500 > Date.now() - t).toBe(true);", errors },
    ],
  });
});

test("oa/next-free-lib", () => {
  tsTester.run("next-free-lib", oaPlugin.rules["next-free-lib"] as Rule.RuleModule, {
    valid: [
      { code: 'import type { NextRequest } from "next/server";\nimport { db } from "@/lib/db";', filename: repoFile("src/lib/pms/service.ts") },
      { code: 'import { getCurrentUser } from "@/lib/auth/dal";', filename: repoFile("src/lib/example.test.ts") },
    ],
    invalid: [
      {
        code: 'import { z } from "zod";\nimport { revalidatePath } from "next/cache";',
        filename: repoFile("src/lib/crm/service.ts"),
        errors: [{ messageId: "nextImport", line: 2 }],
      },
      {
        // 间接引用：读当前用户的模块会用到 next/headers
        code: 'import { requireUser } from "@/lib/auth/dal";',
        filename: repoFile("src/lib/pms/service.ts"),
        errors: [{ message: /src\/lib\/auth\/dal\.ts → next\/headers/ }],
      },
      {
        code: 'const load = () => import("@/lib/orca/route-guard");',
        filename: repoFile("server/example.ts"),
        errors: [{ message: /src\/lib\/orca\/route-guard\.ts → src\/lib\/auth\/dal\.ts → next\/headers/ }],
      },
    ],
  });
});

test("oa/orca-route-guard", () => {
  tsTester.run("orca-route-guard", oaPlugin.rules["orca-route-guard"] as Rule.RuleModule, {
    valid: [
      {
        code: 'export async function POST(req: Request) { try { const user = await requireOrcaRouteUser("user", "reply"); const body = await readOrcaJsonBody(req); return ok(user, body); } catch (e) { return fail(e); } }',
      },
      { code: "export async function GET(req: Request) { return Response.json(await load(req)); }" },
      { code: "export async function DELETE() { return retiredMethodNotFound(); }" },
      // 读的是上游响应，不是请求体
      { code: 'export const POST = async (req: Request) => { await requireOrcaRouteUser("admin", "x"); const res = await fetch("/x"); return res.json(); };' },
    ],
    invalid: [
      {
        code: "export async function POST(req: Request) { const body = await readOrcaJsonBody(req); return save(body); }",
        errors: [{ messageId: "missingGuard" }],
      },
      {
        code: 'export async function PUT(req: Request) { const body = await readOrcaJsonBody(req); await requireOrcaRouteUser("user", "x"); return save(body); }',
        errors: [{ messageId: "bodyBeforeGuard" }],
      },
      {
        code: 'export const PATCH = async (req: Request) => { await requireOrcaRouteUser("user", "x"); return save(await req.json()); };',
        errors: [{ messageId: "rawBody" }],
      },
    ],
  });
});

test("oa/setup-db-first", () => {
  tsTester.run("setup-db-first", oaPlugin.rules["setup-db-first"] as Rule.RuleModule, {
    valid: [
      { code: 'import assert from "node:assert/strict";\nimport "./setup-db";\nimport { db } from "@/lib/db";' },
      { code: 'import type { Tx } from "@/lib/db";\nimport "./task-setup-db";\nimport { db } from "@/lib/db";' },
      { code: 'import { z } from "zod";\nimport { parse } from "@/lib/simple-markdown";' },
    ],
    invalid: [
      {
        code: 'import { db } from "@/lib/db";\nimport "./setup-db";',
        errors: [{ messageId: "setupDbFirst", line: 1 }],
      },
      {
        code: 'import { seed } from "./v5-harness";\nimport "../orca/setup-db";',
        errors: [{ messageId: "setupDbFirst", line: 1 }],
      },
    ],
  });
});

test("oa/bounded-url-parse", () => {
  const errors = [{ messageId: "boundedUrlParse" }];
  tsTester.run("bounded-url-parse", oaPlugin.rules["bounded-url-parse"] as Rule.RuleModule, {
    valid: [
      { code: "const u = new URL('wss://rt.example.com/');" },
      { code: "const p = new URLSearchParams(location.search); const s = url.toString();" },
      { code: "import { fileURLToPath } from 'url'; import * as nodeUrl from 'node:url';" },
      { code: "const parsed = parseUrlBounded(input, base);" },
    ],
    invalid: [
      { code: "const u = new window.URL(input);", errors },
      { code: "const u = new self.URL(input);", errors },
      { code: "const u = new URL(`https://${host}/`);", errors },
      { code: "const u = new URL(input as string);", errors },
      { code: "const ok = URL.canParse('https://example.com/');", errors },
      { code: "const ok = globalThis.URL.canParse(input);", errors },
      { code: "import { fileURLToPath, parse as parseUrl, format } from 'url';", errors: [...errors, ...errors] },
    ],
  });
});
