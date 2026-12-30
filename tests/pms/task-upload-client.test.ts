// 任务附件上传的浏览器端公共层：预检、剪贴板取文件、单文件 XHR、并发队列、拖拽判断
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { clipboardImageName, extractClipboardFiles, readClipboardFiles } from "@/lib/clipboard";
import { UPLOAD_MAX_BYTES } from "@/lib/docs/upload-formats";
import { MAX_FILES_PER_BATCH, TaskUploadError, uploadTaskFileWithProgress, validateTaskUploadFiles } from "@/lib/pms/task-upload-client";
import { createTaskUploadQueue, type TaskUploadItem } from "@/lib/pms/task-upload-queue";
import { draggedFileCount, hasDraggedFiles } from "@/lib/pms/task-file-drag";

const file = (name: string, type = "", size = 3) => {
  const f = new File(["abc"], name, { type });
  if (size !== 3) Object.defineProperty(f, "size", { value: size });
  return f;
};

describe("validateTaskUploadFiles", () => {
  const reasons = (files: File[], opts: Parameters<typeof validateTaskUploadFiles>[1]) => validateTaskUploadFiles(files, opts).rejected.map((r) => r.reason);

  it("空文件、恰好 50 MiB、超出 1 字节", () => {
    const res = validateTaskUploadFiles([file("空.pdf", "", 0), file("刚好.pdf", "", UPLOAD_MAX_BYTES), file("超了.pdf", "", UPLOAD_MAX_BYTES + 1)], { scope: "ATTACHMENT" });
    assert.deepEqual(res.accepted.map((f) => f.name), ["刚好.pdf"]);
    assert.match(res.rejected[0].reason, /空文件/);
    assert.match(res.rejected[1].reason, /50MB/);
  });

  it("不支持的格式被拒；SVG 可以当附件，不能当内联图片", () => {
    assert.match(reasons([file("a.exe")], { scope: "ATTACHMENT" })[0], /不支持/);
    assert.equal(reasons([file("a.svg", "image/svg+xml")], { scope: "ATTACHMENT" }).length, 0);
    for (const f of [file("a.svg", "image/svg+xml"), file("伪装.png", "image/svg+xml"), file("a.pdf", "application/pdf")]) {
      assert.match(reasons([f], { scope: "INLINE" })[0], /PNG/, f.name);
    }
    assert.equal(reasons([file("a.png", "image/png"), file("无类型.JPG")], { scope: "INLINE" }).length, 0);
  });

  it("超过件数上限的部分被拒，被拒的文件不占名额", () => {
    const many = Array.from({ length: MAX_FILES_PER_BATCH + 1 }, (_, i) => file(`${i}.pdf`));
    const res = validateTaskUploadFiles([file("坏.exe"), ...many], { scope: "ATTACHMENT" });
    assert.equal(MAX_FILES_PER_BATCH, 20);
    assert.equal(res.accepted.length, 20);
    assert.match(res.rejected.at(-1)!.reason, /20/);
    assert.equal(validateTaskUploadFiles(many, { scope: "ATTACHMENT", maxFiles: 2 }).accepted.length, 2);
  });
});

describe("extractClipboardFiles", () => {
  const data = (files: File[], items: (File | string)[] = []) =>
    ({ files, items: items.map((it) => (typeof it === "string" ? { kind: "string", type: it, getAsFile: () => null } : { kind: "file", type: it.type, getAsFile: () => it })) }) as unknown as DataTransfer;
  const now = new Date(2026, 11, 30, 9, 5, 7);

  it("files 与 items 指向同一文件时只取一份；只在 items 里的也取到", () => {
    const real = file("合同.pdf", "application/pdf");
    assert.deepEqual(extractClipboardFiles(data([real], ["text/plain", file("合同.pdf", "application/pdf")])).map((f) => f.name), ["合同.pdf"]);
    assert.deepEqual(extractClipboardFiles(data([], [real])).map((f) => f.name), ["合同.pdf"]);
    assert.deepEqual(extractClipboardFiles(data([real, file("b.md")], [real])).map((f) => f.name), ["合同.pdf", "b.md"]);
    assert.deepEqual(extractClipboardFiles(null), []);
  });

  it("截图的默认名换成 截图-时间，真实文件名不动", () => {
    const names = extractClipboardFiles(data([file("image.png", "image/png"), file("", "image/jpeg"), file("原型 image.png", "image/png")]), now).map((f) => f.name);
    assert.deepEqual(names, ["截图-20261230-090507.png", "截图-20261230-090507.jpg", "原型 image.png"]);
    assert.equal(clipboardImageName("image/webp", now), "截图-20261230-090507.webp");
  });
});

describe("readClipboardFiles", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setClipboard = (clipboard: unknown) => Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true });
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
  });
  const item = (types: string[]) => ({ types, getType: async (type: string) => new Blob(["x"], { type }) });

  it("有图片：每项取一张并命名", async () => {
    setClipboard({ read: async () => [item(["text/html", "image/png"])] });
    const res = await readClipboardFiles();
    assert.equal(res.status, "ok");
    assert.ok(res.status === "ok" && res.files.length === 1 && /^截图-\d{8}-\d{6}\.png$/.test(res.files[0].name) && res.files[0].type === "image/png");
  });

  it("没有图片、不支持、被拒绝、其他错误", async () => {
    setClipboard({ read: async () => [item(["text/plain"])] });
    assert.equal((await readClipboardFiles()).status, "empty");
    setClipboard(undefined);
    assert.equal((await readClipboardFiles()).status, "unsupported");
    setClipboard({ writeText: async () => {} });
    assert.equal((await readClipboardFiles()).status, "unsupported");
    setClipboard({ read: async () => Promise.reject(new DOMException("no", "NotAllowedError")) });
    assert.equal((await readClipboardFiles()).status, "denied");
    setClipboard({ read: async () => Promise.reject(new DOMException("bad", "DataError")) });
    assert.equal((await readClipboardFiles()).status, "error");
  });
});

class FakeXhr {
  static last: FakeXhr;
  method = "";
  url = "";
  status = 0;
  responseText = "";
  sent: FormData | null = null;
  aborted = false;
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  send(body: FormData) {
    this.sent = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  respond(status: number, body: unknown) {
    this.status = status;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    this.onload?.();
  }
}
const createXhr = () => new FakeXhr() as unknown as XMLHttpRequest;
const failure = (p: Promise<unknown>) =>
  p.then(
    () => assert.fail("应当失败"),
    (e: unknown) => {
      assert.ok(e instanceof TaskUploadError);
      return e;
    },
  );

describe("uploadTaskFileWithProgress", () => {
  it("direct：一个请求一个文件，带用途与尺寸，回报进度，返回附件", async () => {
    const seen: number[] = [];
    const { promise } = uploadTaskFileWithProgress({ mode: "direct", taskId: "t/1", file: file("a.png", "image/png"), scope: "INLINE", width: 4, height: 3, onProgress: (p) => seen.push(p), createXhr });
    const xhr = FakeXhr.last;
    assert.equal(`${xhr.method} ${xhr.url}`, "POST /api/pms/tasks/t%2F1/attachments");
    assert.deepEqual(["scope", "width", "height"].map((k) => xhr.sent!.get(k)), ["INLINE", "4", "3"]);
    assert.equal(xhr.sent!.getAll("files").length, 1);
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 1, total: 3 });
    xhr.upload.onprogress!({ lengthComputable: false, loaded: 0, total: 0 });
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 3, total: 3 });
    xhr.respond(201, { attachment: { id: "x", fileName: "a (1).png" } });
    assert.equal((await promise).fileName, "a (1).png");
    assert.deepEqual(seen, [33, 100]);
  });

  it("staged：走暂存接口，返回令牌", async () => {
    const { promise } = uploadTaskFileWithProgress({ mode: "staged", file: file("a.pdf"), scope: "ATTACHMENT", createXhr });
    assert.equal(FakeXhr.last.url, "/api/pms/tasks/staged-uploads");
    FakeXhr.last.respond(201, { uploads: [{ token: "tsu_1", fileName: "a.pdf" }] });
    assert.equal((await promise).token, "tsu_1");
  });

  it("各状态码都有中文说明；服务端给了原因就用服务端的", async () => {
    for (const status of [400, 401, 403, 404, 410, 413, 415, 422, 500, 502]) {
      const { promise } = uploadTaskFileWithProgress({ mode: "direct", taskId: "t", file: file("a.pdf"), scope: "ATTACHMENT", createXhr });
      FakeXhr.last.respond(status, "<html>proxy</html>");
      const e = await failure(promise);
      assert.equal(e.status, status);
      assert.equal(e.code, "http");
      assert.match(e.message, /[\u4e00-\u9fa5]/);
    }
    const { promise } = uploadTaskFileWithProgress({ mode: "direct", taskId: "t", file: file("a.pdf"), scope: "ATTACHMENT", createXhr });
    FakeXhr.last.respond(422, { error: "「a.pdf」未通过安全检查：测试" });
    assert.equal((await failure(promise)).message, "「a.pdf」未通过安全检查：测试");
  });

  it("成功状态但没有附件、断网、取消", async () => {
    const start = () => uploadTaskFileWithProgress({ mode: "direct", taskId: "t", file: file("a.pdf"), scope: "ATTACHMENT", createXhr });
    let h = start();
    FakeXhr.last.respond(201, {});
    assert.equal((await failure(h.promise)).code, "http");
    h = start();
    FakeXhr.last.onerror!();
    assert.equal((await failure(h.promise)).code, "network");
    h = start();
    h.abort();
    assert.ok(FakeXhr.last.aborted);
    assert.equal((await failure(h.promise)).code, "canceled");
  });
});

describe("createTaskUploadQueue", () => {
  type Job = { name: string; resolve: (v: string) => void; reject: (e: unknown) => void; progress: (p: number) => void; aborted: boolean };
  const setup = () => {
    const jobs: Job[] = [];
    const done: string[] = [];
    const queue = createTaskUploadQueue<string>();
    queue.connect({
      start: (item, onProgress) => {
        const job = { name: item.file.name, progress: onProgress, aborted: false } as Job;
        const promise = new Promise<string>((resolve, reject) => Object.assign(job, { resolve, reject }));
        jobs.push(job);
        return {
          promise,
          abort: () => {
            job.aborted = true;
            job.reject(new TaskUploadError("canceled", "已取消"));
          },
        };
      },
      onDone: (_item, result) => done.push(result),
    });
    const status = () => queue.getSnapshot().map((i: TaskUploadItem) => i.status);
    return { jobs, done, queue, status };
  };
  const files = (n: number) => Array.from({ length: n }, (_, i) => file(`${i}.pdf`));
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("最多同时传 3 个，完成一个补一个", async () => {
    const { jobs, done, queue, status } = setup();
    queue.enqueue(files(5), "ATTACHMENT");
    assert.equal(jobs.length, 3);
    assert.deepEqual(status(), ["uploading", "uploading", "uploading", "queued", "queued"]);
    jobs[1].progress(40);
    assert.equal(queue.getSnapshot()[1].progress, 40);
    jobs[1].resolve("ok");
    await settle();
    assert.equal(jobs.length, 4);
    assert.deepEqual(done, ["ok"]);
    assert.equal(status()[1], "done");
    queue.clearFinished();
    assert.equal(queue.getSnapshot().length, 4);
  });

  it("失败可重试，取消会中断请求，移除后不再出现", async () => {
    const { jobs, done, queue, status } = setup();
    const [a, b] = queue.enqueue(files(2), "ATTACHMENT");
    jobs[0].reject(new TaskUploadError("network", "网络错误"));
    queue.cancel(b);
    await settle();
    assert.deepEqual(status(), ["error", "canceled"]);
    assert.equal(queue.getSnapshot()[0].error, "网络错误");
    assert.ok(jobs[1].aborted);
    queue.retry(a);
    assert.equal(status()[0], "uploading");
    jobs[2].resolve("again");
    await settle();
    assert.deepEqual(done, ["again"]);
    queue.dismiss(b);
    assert.deepEqual(status(), ["done"]);
  });

  it("取消后立刻重试：旧请求的结局不影响新请求", async () => {
    const { jobs, queue, status } = setup();
    const [id] = queue.enqueue(files(1), "ATTACHMENT");
    queue.cancel(id);
    queue.retry(id);
    await settle();
    assert.deepEqual(status(), ["uploading"]);
    assert.equal(jobs.length, 2);
  });

  it("重置：中断全部，迟到的结果不回调；之后还能继续用", async () => {
    const { jobs, done, queue } = setup();
    queue.enqueue(files(4), "ATTACHMENT");
    queue.reset();
    assert.ok(jobs.every((j) => j.aborted));
    await settle();
    assert.equal(queue.getSnapshot().length, 0);
    assert.equal(jobs.length, 3);
    assert.deepEqual(done, []);
    queue.enqueue(files(1), "ATTACHMENT");
    assert.equal(jobs.length, 4);
  });
});

describe("拖拽判断", () => {
  it("只认文件；数量拿不到时返回 null", () => {
    assert.equal(hasDraggedFiles({ types: ["Files"] }), true);
    assert.equal(hasDraggedFiles({ types: ["text/plain", "text/uri-list"] }), false);
    assert.equal(hasDraggedFiles(null), false);
    assert.equal(draggedFileCount({ items: [{ kind: "file" }, { kind: "string" }, { kind: "file" }] }), 2);
    assert.equal(draggedFileCount({ items: [] }), null);
    assert.equal(draggedFileCount({}), null);
  });
});
