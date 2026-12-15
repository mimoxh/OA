import test from "node:test";
import { RuleTester } from "eslint";
import type { Rule } from "eslint";
import oaPlugin from "../../eslint-rules/index.mjs";

const tester = new RuleTester({
  plugins: { oa: oaPlugin },
  languageOptions: {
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
    ],
  });
});
