// 给 agent 看的文档只写检查拦不住的事；这里保证它们提到的路径和标识符真实存在，且每轮都会加载的 AGENTS.md 不再越写越长
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { test } from "node:test";
import { ALL_PERMISSIONS, CORE_MODULES } from "@/lib/permissions";

const DOCS = ["AGENTS.md", "docs/DEVELOPMENT.md", ...fs.readdirSync("docs/agents").map((f) => `docs/agents/${f}`), ".agents/skills/oa-module-development/SKILL.md"];
const REPO_PATH = /^(?:src|docs|tests|scripts|server|prisma|desktop|mobile|eslint-rules|\.agents|\.github)\/[\w./()[\]-]+$/;
const IDENTIFIER = /^([A-Za-z]+[a-z0-9][A-Z]\w*|[A-Z][A-Z0-9]*_[A-Z0-9_]+)(?:\(.*\))?$/;
const MAX_ROOT_BYTES = 8 * 1024;

const codeSpans = (file: string) => [...fs.readFileSync(file, "utf8").matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);

test("文档里的仓库路径都存在", () => {
  const missing = DOCS.flatMap((doc) => codeSpans(doc).filter((s) => REPO_PATH.test(s) && !fs.existsSync(s)).map((s) => `${doc}: ${s}`));
  assert.deepEqual(missing, [], "改名或删除后同步修改文档，或删掉这句话");
});

test("文档里的函数、类型与字段名在代码里都能找到", () => {
  const files = execFileSync("git", ["ls-files", "src", "server", "scripts", "prisma", "tests", "*.config.*"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter((f) => /\.(?:tsx?|mjs|prisma)$/.test(f) && f !== "tests/lint/agent-docs.test.ts" && fs.existsSync(f));
  const known = new Set<string>();
  for (const file of files) for (const word of fs.readFileSync(file, "utf8").match(/\w+/g) ?? []) known.add(word);
  const missing = DOCS.flatMap((doc) =>
    codeSpans(doc).flatMap((span) => {
      const name = IDENTIFIER.exec(span)?.[1];
      return name && !known.has(name) ? [`${doc}: ${name}`] : [];
    }),
  );
  assert.deepEqual(missing, [], "这些名字已不存在：按现在的代码改写，或删掉这句话");
});

test("AGENTS.md 保持精简", () => {
  const bytes = Buffer.byteLength(fs.readFileSync("AGENTS.md", "utf8").replace(/\r\n/g, "\n"));
  assert.ok(bytes <= MAX_ROOT_BYTES, `AGENTS.md ${bytes} 字节，上限 ${MAX_ROOT_BYTES}。能检查的写成 lint 或测试；只和某个模块有关的写进 docs/agents/`);
});

// orca: 与 workflow: 开头的还有脚本名和内部键，只查核心模块
test("文档里的权限点都存在", () => {
  const modules = CORE_MODULES.map((m) => m.key).join("|");
  const missing = DOCS.flatMap((doc) =>
    [...fs.readFileSync(doc, "utf8").matchAll(new RegExp(`\\b(?:${modules}|settings):[a-z_]+\\b`, "g"))].map((m) => m[0]).filter((p) => !(ALL_PERMISSIONS as string[]).includes(p)).map((p) => `${doc}: ${p}`),
  );
  assert.deepEqual(missing, [], "按 src/lib/permissions.ts 改成现在的权限点");
});
