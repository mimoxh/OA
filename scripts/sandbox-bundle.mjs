/** 工作流沙箱子进程（src/lib/workflow/sandbox/child.ts）的打包约定，Docker 与桌面两个打包脚本共用 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** esbuild 入口。产物名要与 child.ts 里查找的一致 */
export const SANDBOX_ENTRIES = {
  "oa-workflow-js": "server/workers/workflow-js.ts",
  "oa-workflow-sql": "server/workers/workflow-sql.ts",
};

/** better-sqlite3 是随包携带的原生模块；pg-native 是 pg 的可选加速模块，我们不安装 */
export const SANDBOX_EXTERNAL = ["better-sqlite3", "pg-native"];

/** 把 QuickJS 的 WASM 放到入口旁边，workflow-js.ts 按自己的位置加载 */
export function copyQuickjsWasm(root, outDir) {
  // WASM 在 quickjs-emscripten 的依赖里，pnpm 不会把它提升到顶层，要从它的真实位置解析
  const from = createRequire(fs.realpathSync(path.join(root, "node_modules/quickjs-emscripten/package.json")));
  fs.copyFileSync(from.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"), path.join(outDir, "oa-quickjs.wasm"));
}
