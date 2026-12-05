// pdf.js 的 worker 入口没有类型声明；服务端全文提取只用它导出的 WorkerMessageHandler（挂到 globalThis.pdfjsWorker）
declare module "pdfjs-dist/legacy/build/pdf.worker.mjs" {
  export const WorkerMessageHandler: unknown;
}
