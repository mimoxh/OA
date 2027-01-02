/** CalDAV 协议层（RFC 4791 的必要子集）：认证、发现、读取、写入。业务规则在 phone.ts */
import "server-only";
import { Buffer } from "node:buffer";
import { hitRateLimit } from "@/lib/ai/rate-limit";
import type { db } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { authenticateCredential, type CalendarUser } from "./credentials";
import { APPLE, CALDAV, child, childrenOf, CS, DAV, el, escapeXml, is, parseXml, xmlDocument, XmlError, type XmlNode } from "./dav-xml";
import { loadPreference, toOutgoing } from "./exposure";
import { buildCalendar, IcsError, MAX_ICS_BYTES, parseTimeValue, instantOf } from "./ics";
import { collectionTag, DavError, deleteResource, findResource, listCollections, listResources, putResource, type Collection, type Preconditions, type Resource } from "./phone";

type RootClient = typeof db;
export type CaldavRequest = { method: string; url: string; header: (name: string) => string | null; remote: string; body: () => Promise<Buffer | null> };
export type CaldavResponse = { status: number; headers?: Record<string, string>; body?: string };

export const CALDAV_ROOT = "/caldav/";
export const WELL_KNOWN = "/.well-known/caldav";
/** 请求体上限，与单条日程上限一致 */
export const MAX_BODY_BYTES = MAX_ICS_BYTES;
const MAX_MULTIGET = 200;
const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, REPORT";
const FAIL_LIMIT = 30;
const FAIL_WINDOW_MS = 10 * 60_000;

// ───────────── 路径 ─────────────

type Route = { kind: "root" } | { kind: "principal" } | { kind: "home" } | { kind: "collection"; collection: string } | { kind: "resource"; collection: string; name: string };

/** 按原始字符串匹配，不做规范化：出现上级目录、编码的斜杠或点、反斜杠、重复斜杠都当作不存在 */
export function routeOf(rawUrl: string): Route | null {
  const path = rawUrl.split("?", 1)[0];
  if (path.length > 1024 || /\.\.|%2e|%2f|%5c|%00|\\|\/\//i.test(path)) return null;
  const p = path.endsWith("/") ? path.slice(0, -1) : path;
  if (p === "/caldav") return { kind: "root" };
  if (p === "/caldav/principals/me") return { kind: "principal" };
  if (p === "/caldav/calendars/me") return { kind: "home" };
  const m = /^\/caldav\/calendars\/me\/([A-Za-z0-9_-]{1,64})(?:\/([^/]+))?$/.exec(p);
  if (!m) return null;
  if (m[2] === undefined) return { kind: "collection", collection: m[1] };
  if (path.endsWith("/")) return null;
  try {
    const name = decodeURIComponent(m[2]);
    return name.length <= 255 && !/[\u0000-\u001f\u007f/\\]/.test(name) ? { kind: "resource", collection: m[1], name } : null;
  } catch {
    return null;
  }
}

const PRINCIPAL = "/caldav/principals/me/";
const HOME = "/caldav/calendars/me/";
const collectionHref = (id: string) => `${HOME}${id}/`;
const resourceHref = (collection: string, name: string) => `${collectionHref(collection)}${encodeURIComponent(name)}`;
const href = (path: string) => el(DAV, "href", escapeXml(path));

// ───────────── 响应 ─────────────

const xml = (status: number, body: string): CaldavResponse => ({ status, headers: { "Content-Type": "application/xml; charset=utf-8" }, body });
const multistatus = (responses: string[]) => xml(207, xmlDocument("multistatus", responses.join("")));
const DAV_CONDITIONS = new Set(["supported-report", "propfind-finite-depth"]);
const failure = (status: number, condition?: string): CaldavResponse => (condition ? xml(status, xmlDocument("error", el(DAV_CONDITIONS.has(condition) ? DAV : CALDAV, condition))) : { status });

type PropName = { ns: string; name: string };
const keyOf = (p: PropName) => `${p.ns} ${p.name}`;
/** 某个资源的全部属性；值为已生成的 XML，按需计算 */
type Props = Map<string, { ns: string; name: string; value: () => string }>;
const props = (list: [ns: string, name: string, value: () => string][]): Props => new Map(list.map(([ns, name, value]) => [keyOf({ ns, name }), { ns, name, value }]));

function response(path: string, all: Props, wanted: PropName[] | null, namesOnly = false): string {
  const found: string[] = [];
  const missing: string[] = [];
  for (const w of wanted ?? [...all.values()].filter((p) => !(p.ns === CALDAV && p.name === "calendar-data"))) {
    const p = all.get(keyOf(w));
    if (p) found.push(el(p.ns, p.name, namesOnly ? "" : p.value()));
    else if (/^[\w.-]+$/.test(w.name)) missing.push(el(w.ns, w.name));
  }
  const stat = (items: string[], status: string) => (items.length ? el(DAV, "propstat", el(DAV, "prop", items.join("")) + el(DAV, "status", `HTTP/1.1 ${status}`)) : "");
  return el(DAV, "response", href(path) + (stat(found, "200 OK") + stat(missing, "404 Not Found") || el(DAV, "propstat", el(DAV, "prop") + el(DAV, "status", "HTTP/1.1 200 OK"))));
}
const missingResponse = (path: string) => el(DAV, "response", href(path) + el(DAV, "status", "HTTP/1.1 404 Not Found"));

const privilege = (name: string) => el(DAV, "privilege", el(DAV, name));
const common = (): [string, string, () => string][] => [
  [DAV, "current-user-principal", () => href(PRINCIPAL)],
  [DAV, "owner", () => href(PRINCIPAL)],
  [DAV, "current-user-privilege-set", () => ["read", "write", "write-content", "bind", "unbind", "read-current-user-privilege-set"].map(privilege).join("")],
];
const collectionType = (...extra: string[]) => el(DAV, "collection") + extra.join("");

const rootProps = (): Props => props([[DAV, "resourcetype", () => collectionType()], [DAV, "displayname", () => "OA"], ...common()]);
const principalProps = (user: CalendarUser): Props =>
  props([
    [DAV, "resourcetype", () => collectionType(el(DAV, "principal"))],
    [DAV, "displayname", () => escapeXml(user.name)],
    [DAV, "principal-URL", () => href(PRINCIPAL)],
    [CALDAV, "calendar-home-set", () => href(HOME)],
    [CALDAV, "calendar-user-address-set", () => href(`mailto:${user.email}`)],
    ...common(),
  ]);
const homeProps = (): Props => props([[DAV, "resourcetype", () => collectionType()], [DAV, "displayname", () => "OA 日历"], ...common()]);

const collectionProps = (c: Collection, tag: string): Props =>
  props([
    [DAV, "resourcetype", () => collectionType(el(CALDAV, "calendar"))],
    [DAV, "displayname", () => escapeXml(c.name)],
    [CS, "getctag", () => tag],
    [CALDAV, "supported-calendar-component-set", () => `<C:comp name="VEVENT"/>`],
    [CALDAV, "supported-calendar-data", () => `<C:calendar-data content-type="text/calendar" version="2.0"/>`],
    [CALDAV, "max-resource-size", () => String(MAX_ICS_BYTES)],
    [CALDAV, "max-instances", () => "1"],
    [APPLE, "calendar-color", () => (c.id === "oa" ? "#5B7C99FF" : "#9A7B4FFF")],
    [DAV, "supported-report-set", () => ["calendar-query", "calendar-multiget"].map((r) => el(DAV, "supported-report", el(DAV, "report", el(CALDAV, r)))).join("")],
    ...common(),
  ]);

const resourceProps = (r: Resource, ics: () => string): Props =>
  props([
    [DAV, "resourcetype", () => ""],
    [DAV, "getetag", () => escapeXml(r.etag)],
    [DAV, "getcontenttype", () => "text/calendar; charset=utf-8; component=vevent"],
    [CALDAV, "calendar-data", () => escapeXml(ics())],
    ...common(),
  ]);

// ───────────── 处理 ─────────────

const requested = (root: XmlNode | null): PropName[] | null => {
  const list = root && child(root, DAV, "prop")?.children;
  return list ? list.map(({ ns, name }) => ({ ns, name })) : null;
};

function credentialsOf(header: string | null): { email: string; password: string } | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? "");
  const text = m && Buffer.from(m[1], "base64").toString("utf8");
  const colon = text ? text.indexOf(":") : -1;
  return text && colon > 0 ? { email: text.slice(0, colon), password: text.slice(colon + 1) } : null;
}

async function readXml(req: CaldavRequest): Promise<XmlNode | null> {
  const body = await req.body();
  if (!body) throw new DavError(413);
  const text = body.toString("utf8");
  return text.trim() ? parseXml(text) : null;
}

/** calendar-query 只支持 VEVENT 加时间范围，其他条件如实返回不支持，不能当成没有条件 */
function queryRange(root: XmlNode): { start: Date | null; end: Date | null } | "none" {
  const unsupported = () => new DavError(403, "supported-filter");
  const top = child(child(root, CALDAV, "filter"), CALDAV, "comp-filter");
  if (!top || top.attrs.name?.toUpperCase() !== "VCALENDAR") throw unsupported();
  if (!top.children.length) return { start: null, end: null };
  const inner = top.children[0];
  if (top.children.length > 1 || !is(inner, CALDAV, "comp-filter")) throw unsupported();
  const kind = inner.attrs.name?.toUpperCase();
  if (kind !== "VEVENT") return "none";
  const range = child(inner, CALDAV, "time-range");
  if (inner.children.length > (range ? 1 : 0)) throw unsupported();
  const at = (v: string | undefined) => {
    if (v === undefined) return null;
    const t = parseTimeValue(v, {}, { name: "VCALENDAR", props: [], children: [] });
    if (!t || t.zone !== "UTC") throw unsupported();
    return instantOf(t);
  };
  return { start: at(range?.attrs.start), end: at(range?.attrs.end) };
}

async function propfind(client: RootClient, user: CalendarUser, route: Route, req: CaldavRequest): Promise<CaldavResponse> {
  const depth = req.header("depth")?.trim();
  if (depth !== "0" && depth !== "1") return failure(403, "propfind-finite-depth");
  const root = await readXml(req);
  if (root && !is(root, DAV, "propfind")) return failure(400);
  const wanted = requested(root);
  const names = !!root && !!child(root, DAV, "propname");
  const deep = depth === "1";
  if (route.kind === "root") return multistatus([response(CALDAV_ROOT, rootProps(), wanted, names)]);
  if (route.kind === "principal") return multistatus([response(PRINCIPAL, principalProps(user), wanted, names)]);
  const collections = await listCollections(client, user.id);
  if (route.kind === "home") {
    const out = [response(HOME, homeProps(), wanted, names)];
    if (deep) for (const c of collections) out.push(response(collectionHref(c.id), collectionProps(c, collectionTag(await listResources(client, user.id, c.id))), wanted, names));
    return multistatus(out);
  }
  const c = collections.find((x) => x.id === route.collection);
  if (!c) return failure(404);
  const pref = await loadPreference(client, user.id);
  const one = (r: Resource) => response(resourceHref(c.id, r.name), resourceProps(r, () => buildCalendar([toOutgoing(r.event, pref)])), wanted, names);
  if (route.kind === "resource") {
    const r = await findResource(client, user.id, c.id, route.name);
    return r ? multistatus([one(r)]) : failure(404);
  }
  const resources = await listResources(client, user.id, c.id);
  return multistatus([response(collectionHref(c.id), collectionProps(c, collectionTag(resources)), wanted, names), ...(deep ? resources.map(one) : [])]);
}

async function report(client: RootClient, user: CalendarUser, collection: string, req: CaldavRequest): Promise<CaldavResponse> {
  const root = await readXml(req);
  if (!root) return failure(400);
  const query = is(root, CALDAV, "calendar-query");
  if (!query && !is(root, CALDAV, "calendar-multiget")) return failure(403, "supported-report");
  const wanted = requested(root);
  const pref = await loadPreference(client, user.id);
  const resources = await listResources(client, user.id, collection);
  const one = (r: Resource) => response(resourceHref(collection, r.name), resourceProps(r, () => buildCalendar([toOutgoing(r.event, pref)])), wanted);
  if (query) {
    const range = queryRange(root);
    if (range === "none") return multistatus([]);
    return multistatus(resources.filter(({ event: e }) => (!range.end || e.startAt < range.end) && (!range.start || e.endAt > range.start || (e.startAt.getTime() === e.endAt.getTime() && e.startAt >= range.start))).map(one));
  }
  const hrefs = childrenOf(root, DAV, "href").map((h) => h.text.trim());
  if (hrefs.length > MAX_MULTIGET) return failure(403, "number-of-matches-within-limits");
  const byName = new Map(resources.map((r) => [r.name, r]));
  return multistatus(
    hrefs.map((h) => {
      const r = routeOf(h.replace(/^https?:\/\/[^/]*/i, ""));
      const hit = r?.kind === "resource" && r.collection === collection ? byName.get(r.name) : undefined;
      return hit ? one(hit) : missingResponse(h);
    }),
  );
}

const PRIVATE = { "Cache-Control": "private, no-store" };

async function dispatch(client: RootClient, user: CalendarUser, route: Route, req: CaldavRequest): Promise<CaldavResponse> {
  if (req.method === "PROPFIND") return propfind(client, user, route, req);
  if (!("collection" in route)) return { status: 405, headers: { Allow: "OPTIONS, PROPFIND" } };
  if (!(await listCollections(client, user.id)).some((c) => c.id === route.collection)) return failure(404);
  if (route.kind === "collection") return req.method === "REPORT" ? report(client, user, route.collection, req) : { status: 405, headers: { Allow: "OPTIONS, PROPFIND, REPORT" } };

  const cond: Preconditions = { ifMatch: req.header("if-match"), ifNoneMatch: req.header("if-none-match") };
  if (req.method === "GET" || req.method === "HEAD") {
    const r = await findResource(client, user.id, route.collection, route.name);
    if (!r) return failure(404);
    return { status: 200, headers: { "Content-Type": "text/calendar; charset=utf-8", ETag: r.etag }, body: buildCalendar([toOutgoing(r.event, await loadPreference(client, user.id))]) };
  }
  if (req.method !== "PUT" && req.method !== "DELETE") return { status: 405, headers: { Allow: ALLOW } };
  const body = req.method === "PUT" ? await req.body() : null;
  if (req.method === "PUT" && !body) return failure(413, "max-resource-size");
  // 写入不返回 ETag：OA 会重新生成内容（如去掉提醒），客户端要再读一次
  const { result, flush } = await withRealtimeBuffer(() =>
    client.$transaction((tx) => (body ? putResource(tx, user, route.collection, route.name, body.toString("utf8"), cond) : deleteResource(tx, user, route.collection, route.name, cond))),
  );
  await flush();
  return { status: result };
}

/** 处理一次 CalDAV 请求。任何响应都不含密码，出错只记错误类型，不记内容 */
export async function handleCaldav(client: RootClient, req: CaldavRequest): Promise<CaldavResponse> {
  const path = req.url.split("?", 1)[0];
  if (path === WELL_KNOWN) return { status: 301, headers: { Location: CALDAV_ROOT } };
  const route = routeOf(req.url);
  if (!route) return failure(404);
  if (req.method === "OPTIONS") return { status: 200, headers: { DAV: "1, calendar-access", Allow: ALLOW } };
  const given = credentialsOf(req.header("authorization"));
  const user = given && (await authenticateCredential(client, "CALDAV", given.password, { email: given.email, userAgent: req.header("user-agent") }));
  if (!user) {
    // 密码约 100 位随机，正确的密码不受限流影响，别人猜错不会把本人锁在外面
    const limited = given && hitRateLimit(`caldav:${req.remote}:${given.email.toLowerCase().slice(0, 200)}`, FAIL_LIMIT, FAIL_WINDOW_MS);
    if (limited) return { status: 429, headers: { "Retry-After": String(FAIL_WINDOW_MS / 1000) } };
    return { status: 401, headers: { "WWW-Authenticate": 'Basic realm="OA Calendar", charset="UTF-8"' } };
  }
  try {
    const res = await dispatch(client, user, route, req);
    return { ...res, headers: { ...PRIVATE, DAV: "1, calendar-access", ...res.headers } };
  } catch (e) {
    if (e instanceof DavError) return failure(e.status, e.condition);
    if (e instanceof IcsError) return failure(403, "valid-calendar-data");
    if (e instanceof XmlError) return failure(400);
    console.error(`[caldav] ${req.method} 处理失败：${e instanceof Error ? e.name : "未知错误"}`);
    return failure(500);
  }
}
