import "server-only";
import { Buffer } from "node:buffer";
import { isAllowedHost, type ResolveHost } from "@/lib/im/webhook-crypto";
import { parseUrlBounded, urlHostnameBounded } from "@/lib/url/bounded";
import { hostOf, workflowSafeFetch, WorkflowOutboundError, type OutboundOptions } from "@/lib/workflow/connect/outbound";
import { CALDAV, child, childrenOf, CS, DAV, escapeXml, is, parseXml, XmlError, type XmlNode } from "../dav-xml";
import { utcText } from "../ics";
import { PROVIDERS } from "../shared";
import { CalendarSyncError, type SyncErrorCode } from "../sync-error";
import type { AdapterContext, CalendarAdapter, KnownResource, PullResult, RemoteCalendar, RemoteResource } from "./types";

const MAX_REDIRECTS = 3;
const BATCH = 40;
/** 一次同步最多逐条确认多少个不在列表里的条目，其余留到下次 */
const MAX_CONFIRM = 100;

const BUILTIN_HOSTS = new Set(Object.values(PROVIDERS).flatMap((p) => (p.server && urlHostnameBounded(p.server)) || []));

/** CALENDAR_ALLOWED_HOSTS：管理员放行的内网 CalDAV 主机，逗号分隔，写法同 WEBHOOK_ALLOWED_HOSTS */
const allowedHosts = () => (process.env.CALENDAR_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

/** 出站规则：内置服务商只走 https；用户填写的地址默认不能指向内网，管理员放行的主机才可以，也只有它们能用 http */
export function outboundFor(url: URL, resolve?: ResolveHost): OutboundOptions {
  const host = hostOf(url).toLowerCase();
  const trusted = isAllowedHost(host, allowedHosts());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && trusted)) throw new CalendarSyncError("BLOCKED");
  return { webdav: true, allowPrivateNetwork: trusted, allowFakeIp: BUILTIN_HOSTS.has(host), resolve };
}

const OUTBOUND_CODES: Partial<Record<WorkflowOutboundError["code"], SyncErrorCode>> = { address_blocked: "BLOCKED", invalid_url: "BLOCKED", tls_failed: "TLS", unsupported_response: "INVALID", response_too_large: "INVALID", headers_too_large: "INVALID" };

type DavResponse = { status: number; headers: Headers; text: string; url: URL };
type DavRequest = { method: string; url: URL; headers?: Record<string, string>; body?: string };

const PROPFIND_BODY = (props: string) => `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:C="${CALDAV}" xmlns:CS="${CS}"><D:prop>${props}</D:prop></D:propfind>`;

type Entry = { href: string; status: number; props: XmlNode[] };

/** 读 207 响应；只收与账户服务器同源的地址，其余丢弃 */
function entriesOf(res: DavResponse): (Entry & { url: URL })[] {
  let root: XmlNode;
  try {
    root = parseXml(res.text);
  } catch (e) {
    if (e instanceof XmlError) throw new CalendarSyncError("INVALID");
    throw e;
  }
  if (!is(root, DAV, "multistatus")) throw new CalendarSyncError("INVALID");
  const codeOf = (n: XmlNode | undefined) => Number(/\s(\d{3})(?:\s|$)/.exec(n?.text ?? "")?.[1] ?? 0);
  return childrenOf(root, DAV, "response").flatMap((r) => {
    const href = child(r, DAV, "href")?.text.trim() ?? "";
    const url = parseUrlBounded(href, res.url);
    if (!href || !url || url.origin !== res.url.origin || url.username || url.password) return [];
    const ok = childrenOf(r, DAV, "propstat").filter((p) => [200, 0].includes(codeOf(child(p, DAV, "status"))));
    return [{ href, url, status: codeOf(child(r, DAV, "status")) || 200, props: ok.flatMap((p) => child(p, DAV, "prop")?.children ?? []) }];
  });
}
const prop = (e: Entry, ns: string, name: string) => e.props.find((p) => is(p, ns, name));
const hrefIn = (e: Entry, ns: string, name: string) => child(prop(e, ns, name), DAV, "href")?.text.trim() || null;

/** 列表里的写法可能与保存的不同（%40 与 @），比较时统一 */
export function hrefKey(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

export function createCaldavAdapter(opts: { resolve?: ResolveHost; fetch?: typeof workflowSafeFetch } = {}): CalendarAdapter {
  const send = opts.fetch ?? workflowSafeFetch;

  /** 发一次请求。网易不返回认证质询，所以首个请求就带凭据；重定向只在同一主机、不降级到 http 时跟随 */
  async function request(ctx: AdapterContext, r: DavRequest): Promise<DavResponse> {
    let url = r.url;
    for (let hop = 0; ; hop++) {
      const auth = `Basic ${Buffer.from(`${ctx.username}:${ctx.secret}`, "utf8").toString("base64")}`;
      let res: Response;
      let text: string;
      try {
        res = await send(url, { method: r.method, headers: { Authorization: auth, "User-Agent": "OA-Calendar/1.0", ...(r.body !== undefined && { "Content-Type": r.method === "PUT" ? "text/calendar; charset=utf-8" : "application/xml; charset=utf-8" }), ...r.headers }, body: r.body, signal: ctx.signal }, outboundFor(url, opts.resolve));
        text = await res.text();
      } catch (e) {
        if (e instanceof CalendarSyncError) throw e;
        throw new CalendarSyncError((e instanceof WorkflowOutboundError && OUTBOUND_CODES[e.code]) || "NETWORK");
      }
      if (res.status === 401) throw new CalendarSyncError("AUTH");
      if (res.status === 429 || res.status === 503) throw new CalendarSyncError("RATE_LIMIT");
      if (res.status >= 500) throw new CalendarSyncError("NETWORK");
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        const next = parseUrlBounded(res.headers.get("location") ?? "", url);
        if (!next || hop >= MAX_REDIRECTS || next.host !== url.host || (url.protocol === "https:" && next.protocol !== "https:") || next.username || next.password) throw new CalendarSyncError("BLOCKED");
        url = next;
        continue;
      }
      return { status: res.status, headers: res.headers, text, url };
    }
  }

  const baseOf = (ctx: AdapterContext) => {
    const url = parseUrlBounded(ctx.serverUrl);
    if (!url) throw new CalendarSyncError("BLOCKED");
    return url;
  };
  const resolveHref = (ctx: AdapterContext, href: string) => {
    const base = baseOf(ctx);
    const url = parseUrlBounded(href, base);
    if (!url || url.origin !== base.origin) throw new CalendarSyncError("BLOCKED");
    return url;
  };

  async function propfind(ctx: AdapterContext, url: URL, depth: "0" | "1", props: string): Promise<ReturnType<typeof entriesOf> | null> {
    const res = await request(ctx, { method: "PROPFIND", url, headers: { Depth: depth }, body: PROPFIND_BODY(props) });
    if (res.status === 207) return entriesOf(res);
    if (res.status === 403) throw new CalendarSyncError("DENIED");
    return null;
  }

  const calendarsIn = (entries: ReturnType<typeof entriesOf>): RemoteCalendar[] =>
    entries
      .filter((e) => child(prop(e, DAV, "resourcetype"), CALDAV, "calendar"))
      .filter((e) => {
        const set = prop(e, CALDAV, "supported-calendar-component-set");
        return !set || childrenOf(set, CALDAV, "comp").some((c) => c.attrs.name?.toUpperCase() === "VEVENT");
      })
      .map((e) => ({ href: e.url.pathname, name: prop(e, DAV, "displayname")?.text.trim().slice(0, 100) || "日历" }));
  const CALENDAR_PROPS = "<D:resourcetype/><D:displayname/><C:supported-calendar-component-set/>";

  async function listCalendars(ctx: AdapterContext): Promise<RemoteCalendar[]> {
    const base = baseOf(ctx);
    // 用户可能直接填了日历或主目录的完整地址，先看它本身，再走标准发现
    const starts = [...new Set([base.pathname === "/" ? "/.well-known/caldav" : base.pathname, "/.well-known/caldav", "/"])];
    let denied = false;
    for (const path of starts) {
      let entries: ReturnType<typeof entriesOf> | null;
      try {
        entries = await propfind(ctx, resolveHref(ctx, path), "0", `${CALENDAR_PROPS}<D:current-user-principal/><C:calendar-home-set/>`);
      } catch (e) {
        // 有的服务对不认识的路径回 403，换下一个入口再试。401 是密码不对，立即停下，免得多次试错被对方锁定
        if (!(e instanceof CalendarSyncError) || (e.code !== "DENIED" && e.code !== "INVALID")) throw e;
        denied ||= e.code === "DENIED";
        continue;
      }
      if (!entries?.length) continue;
      const direct = calendarsIn(entries);
      if (direct.length) return direct;
      let home = entries.map((e) => hrefIn(e, CALDAV, "calendar-home-set")).find(Boolean);
      const principal = entries.map((e) => hrefIn(e, DAV, "current-user-principal")).find(Boolean);
      if (!home && principal) home = (await propfind(ctx, resolveHref(ctx, principal), "0", "<C:calendar-home-set/>"))?.map((e) => hrefIn(e, CALDAV, "calendar-home-set")).find(Boolean);
      const list = calendarsIn((await propfind(ctx, resolveHref(ctx, home ?? path), "1", CALENDAR_PROPS)) ?? []);
      if (list.length) return list;
    }
    throw new CalendarSyncError(denied ? "AUTH" : "NOT_FOUND");
  }

  async function get(ctx: AdapterContext, href: string): Promise<RemoteResource | null> {
    const res = await request(ctx, { method: "GET", url: resolveHref(ctx, href) });
    if (res.status === 404 || res.status === 410) return null;
    if (res.status === 403) throw new CalendarSyncError("DENIED");
    if (res.status !== 200) throw new CalendarSyncError("INVALID");
    return { href, etag: res.headers.get("etag"), ics: res.text };
  }

  type Listed = { href: string; etag: string | null; ics: string | null };
  const listed = (entries: ReturnType<typeof entriesOf>, collection: URL): Listed[] =>
    entries
      .filter((e) => e.status === 200 && e.url.pathname !== collection.pathname && !e.url.pathname.endsWith("/"))
      .map((e) => ({ href: e.url.pathname, etag: prop(e, DAV, "getetag")?.text.trim() || null, ics: prop(e, CALDAV, "calendar-data")?.text.trim() || null }));

  async function pull(ctx: AdapterContext, calendarHref: string, o: Parameters<CalendarAdapter["pull"]>[2]): Promise<PullResult> {
    const url = resolveHref(ctx, calendarHref);
    const day = o.window.start.toISOString().slice(0, 10);
    const head = await propfind(ctx, url, "0", "<CS:getctag/><D:resourcetype/>").catch((e: unknown) => {
      // 整个日历都读不了，按授权失效处理
      throw e instanceof CalendarSyncError && e.code === "DENIED" ? new CalendarSyncError("AUTH") : e;
    });
    if (!head) throw new CalendarSyncError("NOT_FOUND");
    const ctag = head.map((e) => prop(e, CS, "getctag")?.text.trim()).find(Boolean) ?? null;
    const cursor = ctag && JSON.stringify({ ctag, day });
    if (cursor && cursor === o.cursor && !o.refetch.size) return { upserts: [], deletedHrefs: [], cursor, complete: true };

    const query = await request(ctx, {
      method: "REPORT",
      url,
      headers: { Depth: "1" },
      body: `<?xml version="1.0" encoding="utf-8"?><C:calendar-query xmlns:D="DAV:" xmlns:C="${CALDAV}"><D:prop><D:getetag/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="${utcText(o.window.start)}" end="${utcText(o.window.end)}"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`,
    });
    // 不支持按时间查询的服务：改为列出全部条目
    const entries = query.status === 207 ? entriesOf(query) : await propfind(ctx, url, "1", "<D:getetag/><D:resourcetype/>");
    if (!entries) throw new CalendarSyncError("NOT_FOUND");
    const list = listed(entries, url);

    const known = new Map<string, KnownResource>(o.known.map((k) => [hrefKey(k.href), k]));
    const wanted = list.filter((l) => {
      const k = known.get(hrefKey(l.href));
      return !k || !l.etag || l.etag !== k.etag || o.refetch.has(k.href);
    });
    let complete = true;
    const upserts: RemoteResource[] = [];
    const deletedHrefs: string[] = [];
    // 已知条目沿用保存的写法，免得同一条被当成两条
    /** 单条不让读时跳过，其余照常，下次再试 */
    const read = (href: string) =>
      get(ctx, href).catch((e: unknown) => {
        if (!(e instanceof CalendarSyncError) || (e.code !== "DENIED" && e.code !== "INVALID")) throw e;
        complete = false;
        return undefined;
      });
    const nameOf = (href: string) => known.get(hrefKey(href))?.href ?? href;
    for (let i = 0; i < wanted.length; i += BATCH) {
      const batch = wanted.slice(i, i + BATCH);
      const res = await request(ctx, {
        method: "REPORT",
        url,
        headers: { Depth: "1" },
        body: `<?xml version="1.0" encoding="utf-8"?><C:calendar-multiget xmlns:D="DAV:" xmlns:C="${CALDAV}"><D:prop><D:getetag/><C:calendar-data/></D:prop>${batch.map((b) => `<D:href>${escapeXml(b.href)}</D:href>`).join("")}</C:calendar-multiget>`,
      });
      const got = new Map((res.status === 207 ? listed(entriesOf(res), url) : []).map((l) => [hrefKey(l.href), l]));
      for (const b of batch) {
        const hit = got.get(hrefKey(b.href));
        const one = hit?.ics ? { href: b.href, etag: hit.etag ?? b.etag, ics: hit.ics } : await read(b.href);
        if (one) upserts.push({ ...one, href: nameOf(b.href) });
      }
    }
    // 不在列表里可能只是移出了时间范围，逐条确认后才算删除
    const present = new Set(list.map((l) => hrefKey(l.href)));
    const absent = o.known.filter((k) => !present.has(hrefKey(k.href)));
    if (absent.length > MAX_CONFIRM) complete = false;
    for (const k of absent.slice(0, MAX_CONFIRM)) {
      const one = await read(k.href);
      if (one === null) deletedHrefs.push(k.href);
      else if (one && (!one.etag || one.etag !== k.etag)) upserts.push(one);
    }
    return { upserts, deletedHrefs, cursor: complete ? cursor : null, complete };
  }

  return {
    listCalendars,
    get,
    pull,
    async put(ctx, href, ics, etag) {
      // 弱 ETag 不能用于 If-Match；没有版本号可比时直接覆盖，冲突已在拉取时判断过
      const cond: Record<string, string> = etag === null ? { "If-None-Match": "*" } : etag && !etag.startsWith("W/") ? { "If-Match": etag } : {};
      const res = await request(ctx, { method: "PUT", url: resolveHref(ctx, href), headers: cond, body: ics });
      if (res.status === 412 || res.status === 409) throw new CalendarSyncError("CONFLICT");
      if (res.status === 404 || res.status === 410) throw new CalendarSyncError("NOT_FOUND");
      if (res.status < 200 || res.status > 299) throw new CalendarSyncError("DENIED");
      return { etag: res.headers.get("etag") };
    },
    async remove(ctx, href, etag) {
      const res = await request(ctx, { method: "DELETE", url: resolveHref(ctx, href), headers: etag && !etag.startsWith("W/") ? { "If-Match": etag } : {} });
      if (res.status === 412) throw new CalendarSyncError("CONFLICT");
      if (res.status !== 404 && res.status !== 410 && (res.status < 200 || res.status > 299)) throw new CalendarSyncError("DENIED");
    },
  };
}
