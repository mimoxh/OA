import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import oaPlugin from "./eslint-rules/index.mjs";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["**/*.{ts,tsx,mjs,js}"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/exemption-format": "error",
      "oa/no-brand-cast": "error",
    },
  },
  {
    files: ["src/**/*.{ts,tsx,mjs,js}", "scripts/**/*.{ts,tsx,mjs,js}"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/orca-live-rows": "error",
      "oa/orca-run-writes": "error",
      "oa/orca-session-source": "error",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/client-boundary": "error",
    },
  },
  {
    files: ["src/lib/**/*.{ts,tsx}"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/server-only-marker": "error",
    },
  },
  {
    files: ["src/lib/**/*.{ts,tsx,mjs,js}", "src/app/**/*.{ts,tsx,mjs,js}", "server/**/*.{ts,tsx,mjs,js}"],
    ignores: ["src/lib/url/bounded.ts"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/bounded-url-parse": "error",
    },
  },
  {
    files: ["src/lib/orca/**/*.ts", "src/lib/im/**/*.ts", "src/lib/pms/**/*.ts"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/visible-bot-fields": "error",
    },
  },
  {
    files: ["tests/**/*.{ts,tsx,mjs,js}"],
    ignores: ["tests/wait.ts"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/no-fixed-sleep": "error",
    },
  },
  {
    files: ["tests/**/*.{ts,tsx,mjs,js}"],
    plugins: { oa: oaPlugin },
    rules: {
      "oa/no-wall-clock-bound": "error",
    },
  },
  {
    files: ["tests/**/*.{ts,tsx,mjs,js}"],
    ignores: ["tests/orca/platform.ts", "tests/setup-tz.mjs"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:fs",
              importNames: ["symlink", "symlinkSync"],
              message: "Use symlinkDir/symlinkFileOrJunction from tests/orca/platform.ts so symlink fixtures work on Windows junctions.",
            },
            {
              name: "fs",
              importNames: ["symlink", "symlinkSync"],
              message: "Use symlinkDir/symlinkFileOrJunction from tests/orca/platform.ts so symlink fixtures work on Windows junctions.",
            },
            {
              name: "node:fs/promises",
              importNames: ["symlink"],
              message: "Use symlinkDir/symlinkFileOrJunction from tests/orca/platform.ts so symlink fixtures work on Windows junctions.",
            },
            {
              name: "fs/promises",
              importNames: ["symlink"],
              message: "Use symlinkDir/symlinkFileOrJunction from tests/orca/platform.ts so symlink fixtures work on Windows junctions.",
            },
          ],
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "fs",
          property: "symlink",
          message: "Use symlinkDir/symlinkFileOrJunction from tests/orca/platform.ts so symlink fixtures work on Windows junctions.",
        },
        {
          object: "fs",
          property: "symlinkSync",
          message: "Use symlinkDir/symlinkFileOrJunction from tests/orca/platform.ts so symlink fixtures work on Windows junctions.",
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[object.object.name='fs'][object.property.name='promises'][property.name='symlink']",
          message: "Use symlinkDir/symlinkFileOrJunction from tests/orca/platform.ts so symlink fixtures work on Windows junctions.",
        },
        {
          selector: "AssignmentExpression[left.object.object.name='process'][left.object.property.name='env'][left.property.name='TZ']",
          message: "Set TZ in tests/setup-tz.mjs, not in individual test files.",
        },
        {
          selector: "AssignmentExpression[left.object.object.name='process'][left.object.property.name='env'][left.property.value='TZ']",
          message: "Set TZ in tests/setup-tz.mjs, not in individual test files.",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next-*/**",
    "out/**",
    "build/**",
    "desktop/**",
    "mobile/**",
    "next-env.d.ts",
    "src/generated/**",
    // 本地调试脚本与数据目录（均在 .gitignore 中）
    ".tmp/**",
    ".standalone-out/**",
    ".devtest/**",
    "database_server/**",
    "storage/**",
  ]),
]);

export default eslintConfig;
