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
