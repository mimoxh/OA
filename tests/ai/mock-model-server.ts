// 测试用的 OpenAI 兼容模型服务：/v1/models、/v1/audio/transcriptions、/v1/embeddings、/v1/rerank，记录每个请求
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const VOCAB = ["请假", "休假", "年假", "审批", "申请", "报销", "发票", "午餐", "食堂", "菜单", "会议", "纪要", "合同", "客户", "项目", "周报"];
export const MOCK_DIMS = 1024;

export type MockRequest = { method: string; path: string; auth: string | null; json: unknown; multipart: { fields: Record<string, string>; fileBytes: number; fileHead: string; fileType: string | null } | null };

/** 关键词计数 + 很小的底噪：同义词表外的文本彼此相似度很低，便于断言语义命中 */
export function mockVector(text: string, dims = MOCK_DIMS): number[] {
  const v = new Array(dims).fill(0);
  VOCAB.forEach((w, i) => {
    v[i] = text.split(w).length - 1 + 0.01;
  });
  return v;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
  });
}

function parseMultipart(body: Buffer, contentType: string) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  const b = `--${boundary?.[1] ?? boundary?.[2]}`;
  const fields: Record<string, string> = {};
  let fileBytes = 0;
  let fileHead = "";
  let fileType: string | null = null;
  const raw = body.toString("latin1");
  for (const part of raw.split(b)) {
    const idx = part.indexOf("\r\n\r\n");
    if (idx < 0) continue;
    const head = part.slice(0, idx);
    const content = part.slice(idx + 4).replace(/\r\n$/, "");
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (!name) continue;
    if (/filename=/.test(head)) {
      fileBytes = Buffer.from(content, "latin1").byteLength;
      fileHead = content.slice(0, 4);
      fileType = /Content-Type:\s*([^\r\n]+)/i.exec(head)?.[1] ?? null;
    } else fields[name] = Buffer.from(content, "latin1").toString("utf8");
  }
  return { fields, fileBytes, fileHead, fileType };
}

export type MockServer = { url: string; requests: MockRequest[]; close: () => Promise<void>; failNext: (path: string, status: number) => void };

export async function startMockModelServer(opts: { transcript?: string; requireKey?: string; port?: number } = {}): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const failures = new Map<string, number>();
  const server: Server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const body = await readBody(req);
    const ct = req.headers["content-type"] ?? "";
    const multipart = ct.startsWith("multipart/form-data") ? parseMultipart(body, ct) : null;
    let json: unknown = null;
    if (ct.includes("json")) {
      try {
        json = JSON.parse(body.toString("utf8"));
      } catch {
        json = null;
      }
    }
    requests.push({ method: req.method ?? "GET", path, auth: (req.headers.authorization as string | undefined) ?? null, json, multipart });
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (opts.requireKey && req.headers.authorization !== `Bearer ${opts.requireKey}`) return send(401, { error: { message: "Invalid API key" } });
    const fail = failures.get(path);
    if (fail) {
      failures.delete(path);
      return send(fail, { error: { message: `mock failure ${fail}` } });
    }
    if (req.method === "GET" && path === "/v1/models") {
      return send(200, { data: ["Qwen/Qwen3-8B", "FunAudioLLM/SenseVoiceSmall", "BAAI/bge-m3", "BAAI/bge-reranker-v2-m3"].map((id) => ({ id, object: "model" })) });
    }
    if (req.method === "POST" && path === "/v1/audio/transcriptions") {
      if (!multipart?.fileBytes) return send(400, { error: { message: "file is required" } });
      if (!multipart.fields.model) return send(400, { error: { message: "model is required" } });
      return send(200, { text: opts.transcript ?? "模拟识别：请帮我总结今天的会议纪要" });
    }
    if (req.method === "POST" && path === "/v1/embeddings") {
      const input = (json as { input?: unknown })?.input;
      const list = Array.isArray(input) ? (input as string[]) : [String(input ?? "")];
      return send(200, { object: "list", data: list.map((t, index) => ({ object: "embedding", index, embedding: mockVector(t) })), model: (json as { model?: string })?.model });
    }
    if (req.method === "POST" && path === "/v1/rerank") {
      const { query, documents } = json as { query: string; documents: string[] };
      const terms = VOCAB.filter((w) => query.includes(w));
      const results = documents.map((d, index) => ({ index, relevance_score: terms.length ? terms.filter((w) => d.includes(w)).length / terms.length : 0 }));
      results.sort((a, b) => b.relevance_score - a.relevance_score);
      return send(200, { id: "mock", results });
    }
    send(404, { error: { message: "not found" } });
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    requests,
    failNext: (path, status) => failures.set(path, status),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
