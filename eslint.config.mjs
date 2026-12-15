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
      "oa/orca-live-rows": "error",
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
