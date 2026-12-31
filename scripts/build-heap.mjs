/** 打包时 next build 与类型检查需要约 3 GB 的 JS 堆，Node 在内存小的机器上默认只给 2 GB 左右 */
const HEAP_MB = 4096;

/**
 * 给子进程的 NODE_OPTIONS：补上堆上限，保留原有选项；已经自己设过上限的不改。
 * 经环境变量传递，Windows 与 Linux 写法相同，next build 再启动的子进程也能继承。
 */
export function withBuildHeap(nodeOptions = process.env.NODE_OPTIONS ?? "") {
  return /--max[-_]old[-_]space[-_]size/.test(nodeOptions) ? nodeOptions : `${nodeOptions} --max-old-space-size=${HEAP_MB}`.trim();
}
