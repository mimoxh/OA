import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { NextConfig } from "next";

const distDir = process.env.NEXT_DIST_DIR || ".next";
const isolatedTsconfigPath = distDir === ".next" ? null : `tsconfig.${distDir.replace(/^\./, "")}.json`;

if (isolatedTsconfigPath) {
  // Next 16 不重写 extends 配置；复制根配置，让 typegen 的 distDir include 只落在这个隔离副本里。
  const isolatedTsconfigUrl = new URL(isolatedTsconfigPath, import.meta.url);
  if (!existsSync(isolatedTsconfigUrl)) {
    writeFileSync(isolatedTsconfigUrl, readFileSync(new URL("tsconfig.json", import.meta.url)));
  }
}

const nextConfig: NextConfig = {
  // 允许在同一目录并行运行多个 dev 实例（每个实例使用不同 distDir）
  distDir,
  ...(isolatedTsconfigPath ? { typescript: { tsconfigPath: isolatedTsconfigPath } } : {}),
  // 桌面一体包构建时输出可独立运行的 server.js（scripts/desktop/bundle-server.mjs）
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" as const } : {}),
  // dev 下允许通过 127.0.0.1 访问（预览代理 / e2e 多会话）
  allowedDevOrigins: ["127.0.0.1"],
  serverExternalPackages: ["better-sqlite3"],
  // proxy 会缓冲请求体（默认 10MB）；附件上传与导入需要更大的上限
  experimental: {
    proxyClientMaxBodySize: "60mb",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
