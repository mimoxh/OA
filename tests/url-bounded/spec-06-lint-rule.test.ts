// URL 解析加上限 #06「lint 规则 oa/bounded-url-parse」（.scratch/url-hardening/issues/06-lint-rule.md）：
// 在 src/lib、src/app、server 里禁止直接解析 URL（共用模块自己除外），报错信息写明改用 parseUrlBounded / urlHostnameBounded。
// 规则本身用 RuleTester（写法同 tests/lint/oa-eslint-rules.test.ts），生效范围用仓库自己的 lint 配置检查。
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { ESLint, RuleTester } from "eslint";
import type { Rule } from "eslint";
import oaPlugin from "../../eslint-rules/index.mjs";

const TODO = "#06 lint 规则 oa/bounded-url-parse";
const RULE_ID = "oa/bounded-url-parse";
const repoRoot = path.resolve(__dirname, "../..");
const rules = oaPlugin.rules as unknown as Record<string, Rule.RuleModule | undefined>;
const tester = new RuleTester({
  plugins: { oa: oaPlugin },
  languageOptions: { ecmaVersion: 2022, sourceType: "module" },
});
const BOUNDED = /parseUrlBounded/;

let eslint: ESLint | null = null;
/** 用仓库自己的 lint 配置检查一段代码，返回各条消息的 ruleId */
async function ruleIdsAt(relPath: string, code: string): Promise<(string | null)[]> {
  eslint ??= new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, relPath) });
  return result.messages.map((m) => m.ruleId);
}
const DIRECT_PARSE = "export function toUrl(input: string) {\n  return new URL(input);\n}\n";

describe("#06 规则本身", () => {
  it("eslint-rules 提供 bounded-url-parse", { todo: TODO }, () => {
    assert.ok(rules["bounded-url-parse"], "eslint-rules/index.mjs 应导出 bounded-url-parse 规则");
  });

  it("直接解析报错并指向 parseUrlBounded，字面量与无关 API 不报", { todo: TODO }, () => {
    const rule = rules["bounded-url-parse"];
    assert.ok(rule, "eslint-rules/index.mjs 应导出 bounded-url-parse 规则");
    tester.run("bounded-url-parse", rule, {
      valid: [
        { code: 'const u = new URL("https://example.com/");' },
        { code: "const p = new URLSearchParams(query);" },
        { code: 'import { fileURLToPath, pathToFileURL } from "node:url";' },
        { code: "const res = await fetch(input);" },
      ],
      invalid: [
        { code: "const u = new URL(input);", errors: [{ message: BOUNDED }] },
        { code: 'const u = new URL("/x", base);', errors: [{ message: BOUNDED }] },
        { code: "const u = new globalThis.URL(input);", errors: [{ message: BOUNDED }] },
        { code: "const ok = URL.canParse(input);", errors: [{ message: BOUNDED }] },
        { code: "const u = URL.parse(input);", errors: [{ message: BOUNDED }] },
        { code: 'import { parse } from "node:url";', errors: [{ message: BOUNDED }] },
        { code: 'import { resolve as resolveUrl } from "node:url";', errors: [{ message: BOUNDED }] },
        { code: 'import { format } from "url";', errors: [{ message: BOUNDED }] },
        { code: 'import { domainToASCII } from "url";', errors: [{ message: BOUNDED }] },
        { code: 'import { domainToUnicode } from "node:url";', errors: [{ message: BOUNDED }] },
      ],
    });
  });
});

describe("#06 生效范围（仓库自己的 lint 配置）", () => {
  it("前提：虚拟路径上的检查能跑出现有规则的结果（今天就成立）", async () => {
    assert.ok((await ruleIdsAt("src/lib/url-bounded-lint-probe.ts", "/* eslint-disable */\nexport const value = 1;\n")).includes("oa/exemption-format"));
  });

  it("src/lib、src/app、server 下的直接解析报错", { todo: TODO }, async () => {
    for (const rel of ["src/lib/url-bounded-lint-probe.ts", "src/app/url-bounded-lint-probe.ts", "server/url-bounded-lint-probe.ts"]) {
      assert.ok((await ruleIdsAt(rel, DIRECT_PARSE)).includes(RULE_ID), `${rel} 应报 ${RULE_ID}`);
    }
  });

  it("src/components、tests 和共用模块自己不报", { todo: TODO }, async () => {
    assert.ok(rules["bounded-url-parse"], "规则存在时才检查不报的范围");
    for (const rel of ["src/components/url-bounded-lint-probe.tsx", "tests/url-bounded-lint-probe.test.ts", "src/lib/url/bounded.ts"]) {
      assert.ok(!(await ruleIdsAt(rel, DIRECT_PARSE)).includes(RULE_ID), `${rel} 不应报 ${RULE_ID}`);
    }
  });
});
