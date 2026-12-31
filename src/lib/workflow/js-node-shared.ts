/** JS 节点的上限、默认值与说明文案，执行与界面共用 */
export const JS_TIMEOUT_MS = { min: 100, max: 30_000, default: 1_000 } as const;
export const JS_MEMORY_MB = { min: 8, max: 64, default: 32 } as const;
export const MAX_JS_CODE_LENGTH = 50_000;

export const DEFAULT_JS_CODE = `function main(input) {
  return input;
}
`;

/** 编辑界面要展示的说明 */
export const JS_NODE_NOTES = [
  "在独立进程的沙箱里运行，用完即销毁；没有网络、文件和环境变量",
  "返回值要能转成 JSON，最多 64 KB",
  "可以用 Date 和 Math.random，但重跑的结果可能不同",
] as const;
