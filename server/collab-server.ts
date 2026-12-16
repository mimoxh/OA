import type { IncomingMessage, ServerResponse } from "node:http";
import { Redis } from "@hocuspocus/extension-redis";
import { Server, type Hocuspocus } from "@hocuspocus/server";
import { TiptapTransformer } from "@hocuspocus/transformer";
import { getSchema } from "@tiptap/core";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { db } from "@/lib/db";
import { verifyScopedToken } from "@/lib/auth/token";
import { getDocAccess, loadDocUser } from "@/lib/docs/access";
import { COLLAB_FIELD, createSchemaExtensions } from "@/lib/docs/schema";
import { extractText, parseContent } from "@/lib/docs/content";
import { rowDocumentText } from "@/lib/docs/database/rows";
import { syncDocumentLinks } from "@/lib/docs/links";
import { applyDocPatch, docTextHash, DOC_PATCH_MODES, DocPatchError, type DocPatchMode } from "@/lib/docs/patch";
import { parseUrlBounded } from "@/lib/url/bounded";

/** 编辑过程中距上一个历史版本超过该时长时自动生成新版本 */
const VERSION_INTERVAL_MS = 10 * 60 * 1000;
const STATELESS_TYPES = new Set(["title", "comments", "meta", "restored", "trashed"]);

const extensions = createSchemaExtensions();
const schema = getSchema(extensions);

type Context = { userId?: string; name?: string };

function log(...args: unknown[]) {
  console.log(`[collab ${new Date().toLocaleTimeString()}]`, ...args);
}

export async function persistCollabDocument(document: Y.Doc, documentId: string, userId?: string) {
  const existing = await db.document.findUnique({
    where: { id: documentId },
    select: { content: true, title: true, createdById: true, updatedAt: true, isTemplate: true, kind: true },
  });
  if (!existing || existing.kind === "whiteboard") return;
  const json = TiptapTransformer.fromYdoc(document, COLLAB_FIELD);
  const content = JSON.stringify(json);
  const state = Buffer.from(Y.encodeStateAsUpdate(document));
  if (content === existing.content) {
    await db.document.update({ where: { id: documentId }, data: { ydoc: state, updatedAt: existing.updatedAt } });
    return;
  }
  const bodyText = extractText(json);
  const text = existing.kind === "row" ? await rowDocumentText(db, documentId, bodyText) : bodyText;
  await db.document.update({
    where: { id: documentId },
    data: { ydoc: state, content, text, ...(userId ? { updatedById: userId } : {}) },
  });
  await syncDocumentLinks(db, documentId, json, { isTemplate: existing.isTemplate });
  const last = await db.documentVersion.findFirst({
    where: { documentId },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!last || Date.now() - last.createdAt.getTime() > VERSION_INTERVAL_MS) {
    await db.documentVersion.create({
      data: { documentId, title: existing.title, content, createdById: userId ?? existing.createdById },
    });
    log("auto version", documentId);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 2_000_000) reject(new Error("请求体过大"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function authorize(token: unknown, documentId: unknown) {
  if (typeof token !== "string" || typeof documentId !== "string") throw new HttpError(400, "参数错误");
  const session = await verifyScopedToken(token, "collab");
  if (!session?.userId) throw new HttpError(401, "未登录");
  const user = await loadDocUser(session.userId);
  if (!user) throw new HttpError(401, "用户不存在或已停用");
  const res = await getDocAccess(user, documentId);
  if (!res || !res.canRead) throw new HttpError(403, "没有权限访问该文档");
  return { user, ...res };
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** 恢复历史版本：在协同文档内以普通 Yjs 事务写入，所有在线客户端都会收到这次修改，且旧状态无法再被合并回来 */
async function restoreVersion(instance: Hocuspocus, body: Record<string, unknown>) {
  const { user, doc, canWrite } = await authorize(body.token, body.documentId);
  if (!canWrite) throw new HttpError(403, "没有编辑权限");
  if (doc.kind === "whiteboard") throw new HttpError(400, "请通过白板历史版本恢复");
  if (doc.kind === "file") throw new HttpError(400, "上传的文件请通过文件历史版本恢复");
  const version = await db.documentVersion.findUnique({ where: { id: String(body.versionId ?? "") } });
  if (!version || version.documentId !== doc.id) throw new HttpError(404, "版本不存在");

  const conn = await instance.openDirectConnection(doc.id, { userId: user.id, name: user.name } satisfies Context);
  try {
    const live = conn.document;
    if (!live) throw new HttpError(500, "文档加载失败");
    const currentJson = TiptapTransformer.fromYdoc(live, COLLAB_FIELD);
    const current = JSON.stringify(currentJson);
    if (current !== version.content) {
      await db.documentVersion.create({
        data: { documentId: doc.id, title: doc.title, content: current, createdById: user.id },
      });
    }
    await conn.transact((d) => {
      prosemirrorJSONToYXmlFragment(schema, parseContent(version.content), d.getXmlFragment(COLLAB_FIELD));
    });
    await db.document.update({ where: { id: doc.id }, data: { title: version.title, updatedById: user.id } });
    live.broadcastStateless(JSON.stringify({ type: "restored", title: version.title, by: user.name }));
  } finally {
    await conn.disconnect();
  }
  log("restored", doc.id, "->", version.id, "by", user.name);
  return { ok: true };
}

/**
 * AI 修订文档内容：先写入修订前的历史版本快照，再在 Y.Doc 事务内校验乐观锁并写入新内容；
 * 在线协作者实时收到这次修改，断开后持久化 ydoc / content / text / 双链，并清理旧的向量索引（下次检索按新内容重建）。
 */
async function applyContent(instance: Hocuspocus, body: Record<string, unknown>) {
  const { user, doc, canWrite } = await authorize(body.token, body.documentId);
  if (!canWrite) throw new HttpError(403, "没有编辑权限");
  if (doc.kind === "whiteboard" || doc.kind === "database" || doc.kind === "file") throw new HttpError(400, "该类型的文档不支持修订正文");
  const mode = String(body.mode ?? "") as DocPatchMode;
  if (!DOC_PATCH_MODES.includes(mode)) throw new HttpError(400, "不支持的修订方式");
  const patch = { mode, markdown: typeof body.markdown === "string" ? body.markdown : "", heading: typeof body.heading === "string" ? body.heading : null };
  const expected = typeof body.expectedHash === "string" && body.expectedHash ? body.expectedHash : null;

  const conn = await instance.openDirectConnection(doc.id, { userId: user.id, name: user.name } satisfies Context);
  let versionId = "";
  let before = "";
  let after = "";
  try {
    const live = conn.document;
    if (!live) throw new HttpError(500, "文档加载失败");
    const currentJson = TiptapTransformer.fromYdoc(live, COLLAB_FIELD);
    if (expected && docTextHash(currentJson) !== expected) throw new HttpError(409, "文档在生成修订后已被修改，请重新生成修订");
    let next;
    try {
      ({ doc: next, before, after } = applyDocPatch(currentJson, patch));
    } catch (e) {
      if (e instanceof DocPatchError) throw new HttpError(400, e.message);
      throw new HttpError(400, "修订内容不是有效的文档格式");
    }
    const version = await db.documentVersion.create({
      data: { documentId: doc.id, title: doc.title, content: JSON.stringify(currentJson), createdById: user.id },
    });
    versionId = version.id;
    let conflict = false;
    await conn.transact((d) => {
      // 事务内再次校验：两次读取之间如有协作者写入，放弃本次修订
      if (expected && docTextHash(TiptapTransformer.fromYdoc(d, COLLAB_FIELD)) !== expected) {
        conflict = true;
        return;
      }
      prosemirrorJSONToYXmlFragment(schema, next, d.getXmlFragment(COLLAB_FIELD));
    });
    if (conflict) {
      await db.documentVersion.delete({ where: { id: version.id } });
      throw new HttpError(409, "文档在生成修订后已被修改，请重新生成修订");
    }
  } finally {
    await conn.disconnect();
  }
  await db.document.update({ where: { id: doc.id }, data: { updatedById: user.id } });
  await db.aiDocEmbedding.deleteMany({ where: { documentId: doc.id } });
  log("applied", mode, doc.id, "by", user.name);
  return { ok: true, versionId, before, after };
}

/** Next 服务端动作（重命名、移入回收站等）通知在线客户端 */
async function broadcast(instance: Hocuspocus, body: Record<string, unknown>) {
  await authorize(body.token, body.documentId);
  const payload = body.payload as { type?: string } | undefined;
  if (!payload || !STATELESS_TYPES.has(String(payload.type))) throw new HttpError(400, "不支持的消息");
  const live = instance.documents.get(String(body.documentId));
  live?.broadcastStateless(JSON.stringify(payload));
  return { ok: true, delivered: !!live };
}

function createRedisExtension(redisUrl: string): Redis {
  const url = parseUrlBounded(redisUrl);
  if (!url) throw new Error("REDIS_URL 不是有效的网址");
  const host = url.hostname || "127.0.0.1";
  const port = url.port ? Number(url.port) : 6379;
  const dbIndex = url.pathname && url.pathname.length > 1 ? Number(url.pathname.slice(1)) : undefined;
  const options: {
    username?: string;
    password?: string;
    db?: number;
    tls?: Record<string, never>;
  } = {};
  if (url.username) options.username = decodeURIComponent(url.username);
  if (url.password) options.password = decodeURIComponent(url.password);
  if (dbIndex !== undefined && Number.isInteger(dbIndex) && dbIndex >= 0) options.db = dbIndex;
  if (url.protocol === "rediss:") options.tls = {};

  const ext = new Redis({
    host,
    port,
    prefix: "oa-docs",
    options,
  });
  ext.pub.on("error", (err) => console.error("[collab] Redis pub 错误:", err.message));
  ext.sub.on("error", (err) => console.error("[collab] Redis sub 错误:", err.message));
  return ext;
}

const ROUTES: Record<string, (instance: Hocuspocus, body: Record<string, unknown>) => Promise<unknown>> = {
  "/restore": restoreVersion,
  "/broadcast": broadcast,
  "/apply-content": applyContent,
};

export type CollabServerOptions = { port: number; address?: string; redisUrl?: string | null };

/** 创建 Hocuspocus 协同服务（server/collab.ts 启动；测试可在随机端口启动独立实例） */
export function createCollabServer(opts: CollabServerOptions): Server<Context> {
  const redisExt = opts.redisUrl ? createRedisExtension(opts.redisUrl) : null;
  const PORT = opts.port;
  return new Server<Context>({
    name: "oa-docs",
    port: PORT,
    ...(opts.address ? { address: opts.address } : {}),
    quiet: true,
    debounce: 1500,
    maxDebounce: 8000,
    extensions: redisExt ? [redisExt] : [],

    async onListen() {
      log(`Hocuspocus 协同服务已启动 ws://localhost:${PORT}${redisExt ? "（已启用 Redis 多实例同步）" : ""}`);
    },

    async onAuthenticate({ token, documentName, connectionConfig }) {
      const session = await verifyScopedToken(token, "collab");
      if (!session?.userId) throw new Error("未登录或登录已过期");
      const user = await loadDocUser(session.userId);
      if (!user) throw new Error("用户不存在或已停用");
      const res = await getDocAccess(user, documentName);
      if (!res || !res.canRead) throw new Error("没有权限访问该文档");
      if (res.doc.kind === "whiteboard") throw new Error("白板使用独立的编辑接口");
      if (!res.canWrite) connectionConfig.readOnly = true;
      return { userId: user.id, name: user.name } satisfies Context;
    },

    async onLoadDocument({ documentName }) {
      const doc = await db.document.findUnique({ where: { id: documentName }, select: { ydoc: true, content: true, kind: true } });
      if (!doc) throw new Error("文档不存在");
      if (doc.kind === "whiteboard") throw new Error("白板使用独立的编辑接口");
      if (doc.ydoc && doc.ydoc.length > 0) return new Uint8Array(doc.ydoc);
      const json = parseContent(doc.content);
      if (!json.content?.length) return;
      return TiptapTransformer.toYdoc(json, COLLAB_FIELD, extensions);
    },

    async onStoreDocument({ document, documentName, lastContext }) {
      await persistCollabDocument(document, documentName, lastContext?.userId);
    },

    async onStateless({ payload, document, connection }) {
      let msg: { type?: string };
      try {
        msg = JSON.parse(payload);
      } catch {
        return;
      }
      if (!STATELESS_TYPES.has(String(msg.type))) return;
      if ((msg.type === "title" || msg.type === "meta") && connection.readOnly) return;
      document.broadcastStateless(payload, (c) => c !== connection);
    },

    async onRequest({ request, response, instance }) {
      const url = request.url ?? "/";
      if (request.method === "GET" && url.startsWith("/health")) {
        sendJson(response, 200, {
          ok: true,
          documents: instance.getDocumentsCount(),
          connections: instance.getConnectionsCount(),
          redis: Boolean(redisExt),
        });
        throw null;
      }
      const route = Object.keys(ROUTES).find((p) => url === p || url.startsWith(p + "?"));
      if (request.method !== "POST" || !route) return;
      try {
        const body = JSON.parse((await readBody(request)) || "{}");
        const result = await ROUTES[route](instance, body);
        sendJson(response, 200, result);
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) console.error(e);
        sendJson(response, status, { ok: false, error: e instanceof Error ? e.message : "操作失败" });
      }
      // 阻止 Hocuspocus 默认的 HTTP 响应
      throw null;
    },
  });
}
