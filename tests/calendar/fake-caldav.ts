import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/** 内存里的 CalDAV 服务，行为开关用来模拟各家服务商的差异 */
export class FakeCaldav {
  items = new Map<string, string>();
  requests: { method: string; path: string; body: string }[] = [];
  password = "app-code-1234";
  /** PUT 响应不带 ETag */
  omitPutEtag = false;
  /** 不支持按时间查询 */
  noQuery = false;
  readOnly = false;
  listEmpty = false;
  failWith = 0;
  /** 保存时改写内容，如丢掉描述 */
  rewrite: (ics: string) => string = (s) => s;
  /** PUT 之前插入一次别人的修改 */
  beforePut: (() => void) | null = null;
  private server = http.createServer((req, res) => void this.handle(req, res));
  readonly home = "/dav/me/";
  readonly calendar = "/dav/me/cal/";

  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
  }
  get url() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
  reset() {
    this.items.clear();
    this.requests = [];
    Object.assign(this, { password: "app-code-1234", omitPutEtag: false, noQuery: false, readOnly: false, listEmpty: false, failWith: 0, rewrite: (s: string) => s, beforePut: null });
  }
  etag(body: string) {
    return `"${createHash("sha1").update(body).digest("hex").slice(0, 12)}"`;
  }
  href(name: string) {
    return `${this.calendar}${name}.ics`;
  }
  count(method: string) {
    return this.requests.filter((r) => r.method === method).length;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const path = req.url ?? "/";
    const method = req.method ?? "";
    this.requests.push({ method, path, body });
    const end = (status: number, text = "", headers: Record<string, string> = {}) => void res.writeHead(status, headers).end(text);
    if (this.failWith) return end(this.failWith, "内部错误，含敏感内容");
    if (req.headers.authorization !== `Basic ${Buffer.from(`me@qq.com:${this.password}`).toString("base64")}`) return end(401);
    const multi = (items: string[]) => end(207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">${items.join("")}</d:multistatus>`);
    const item = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
    const resource = (href: string, data: boolean) => item(href, `<d:getetag>${this.etag(this.items.get(href)!).replace(/"/g, "&quot;")}</d:getetag>${data ? `<cal:calendar-data><![CDATA[${this.items.get(href)}]]></cal:calendar-data>` : ""}`);
    const all = () => (this.listEmpty ? [] : [...this.items.keys()]);

    if (method === "PROPFIND") {
      if (path === "/.well-known/caldav") return end(302, "", { Location: "/" });
      if (path === "/") return multi([item("/", "<d:current-user-principal><d:href>/p/me/</d:href></d:current-user-principal>")]);
      if (path === "/p/me/") return multi([item(path, `<cal:calendar-home-set><d:href>${this.home}</d:href></cal:calendar-home-set>`)]);
      const cal = item(this.calendar, `<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><d:displayname>我的日历</d:displayname><cs:getctag>${this.etag([...this.items].map(([k, v]) => k + v).join("|")).slice(1, -1)}</cs:getctag>`);
      if (path === this.home) return multi([item(path, "<d:resourcetype><d:collection/></d:resourcetype>"), cal, item("/dav/me/todo/", '<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:supported-calendar-component-set><cal:comp name="VTODO"/></cal:supported-calendar-component-set>')]);
      if (path === this.calendar) return multi([cal, ...(req.headers.depth === "1" ? all().map((h) => resource(h, false)) : [])]);
      return end(404);
    }
    if (method === "REPORT") {
      if (body.includes("calendar-multiget")) return multi([...body.matchAll(/<D:href>([^<]+)</g)].map((m) => m[1]).filter((h) => this.items.has(h)).map((h) => resource(h, true)));
      return this.noQuery ? end(403) : multi(all().map((h) => resource(h, false)));
    }
    const current = this.items.get(path);
    if (method === "GET") return current === undefined ? end(404) : end(200, current, { ETag: this.etag(current) });
    if (method !== "PUT" && method !== "DELETE") return end(405);
    if (this.readOnly) return end(403);
    const hook = this.beforePut;
    this.beforePut = null;
    hook?.();
    const now = this.items.get(path);
    const match = req.headers["if-match"];
    if ((req.headers["if-none-match"] === "*" && now !== undefined) || (match && (now === undefined || match !== this.etag(now)))) return end(412);
    if (method === "DELETE") return end(this.items.delete(path) ? 204 : 404);
    const saved = this.rewrite(body);
    this.items.set(path, saved);
    return end(now === undefined ? 201 : 204, "", this.omitPutEtag ? {} : { ETag: this.etag(saved) });
  }
}
