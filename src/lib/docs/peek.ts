import { db, type DbClient } from "@/lib/db";
import { getDocAccess, type DocUser } from "./access";
import { parseContent, type JSONNode } from "./content";
import { parseFileMeta } from "./upload-formats";

/** 上传文件文档的预览信息（地址都按文档权限校验，不含存储路径） */
export type DocPeekFileMeta = {
  fileName: string;
  mimeType: string;
  size: number;
  fileExt: string;
  /** 页内预览用的地址 */
  previewUrl: string;
  downloadUrl: string;
};

export type DocPeekSummary = {
  status: "ok";
  id: string;
  title: string;
  icon: string | null;
  /** page | row | database | whiteboard | file */
  kind: string;
  spaceName: string;
  updatedAt: string;
  fileMeta?: DocPeekFileMeta;
};

/** 完整预览：在线文档 / 多维表格行额外带只读正文 */
export type DocPeekDetail = DocPeekSummary & { content?: JSONNode };

export type DocPeekDenied = { status: "forbidden" } | { status: "not_found" };
export type DocPeekSummaryResult = DocPeekSummary | DocPeekDenied;
export type DocPeekResult = DocPeekDetail | DocPeekDenied;

const CONTENT_KINDS = new Set(["page", "row"]);

/**
 * 按当前查看者的权限取文档的预览数据。
 * 文档不存在或已在回收站返回 not_found，没有查看权限返回 forbidden；这两种结果都不带标题、正文或文件信息。
 */
export async function peekDocument(user: DocUser, docId: string, opts: { summary?: boolean } = {}, client: DbClient = db): Promise<DocPeekResult> {
  const res = docId && docId.length <= 64 ? await getDocAccess(user, docId, client) : null;
  if (!res) return { status: "not_found" };
  if (!res.access.canView) return { status: "forbidden" };
  const { doc } = res;
  if (doc.deletedAt) return { status: "not_found" };

  const out: DocPeekDetail = {
    status: "ok",
    id: doc.id,
    title: doc.title || "无标题",
    icon: doc.icon,
    kind: doc.kind,
    spaceName: doc.space.name,
    updatedAt: doc.updatedAt.toISOString(),
  };
  if (doc.kind === "file") {
    const meta = parseFileMeta(doc.content);
    if (meta) {
      const base = `/api/docs/${doc.id}/file`;
      out.fileMeta = {
        fileName: meta.fileName,
        mimeType: meta.mediaType,
        size: meta.size,
        fileExt: meta.ext,
        previewUrl: `${base}?v=${meta.version}`,
        downloadUrl: `${base}?v=${meta.version}&download=1`,
      };
    }
  }
  if (!opts.summary && CONTENT_KINDS.has(doc.kind)) out.content = parseContent(doc.content);
  return out;
}

export function peekStatusCode(result: DocPeekResult): number {
  return result.status === "ok" ? 200 : result.status === "forbidden" ? 403 : 404;
}

/** GET /api/docs/[id]/peek 的响应：200 / 403 / 404，一律不缓存 */
export async function docPeekResponse(user: DocUser, docId: string, opts: { summary?: boolean } = {}, client: DbClient = db): Promise<Response> {
  const result = await peekDocument(user, docId, opts, client);
  return Response.json(result, { status: peekStatusCode(result), headers: { "Cache-Control": "no-store" } });
}
