// T11 / 1.2：个性化背景的接口验收（真实路由 + 真实 SQLite + 临时附件目录，只替换会话）。
import "../oa-5tasks/setup-db";
import { drainAfterTasks, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { loadModule } from "../oa-5tasks/support";

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
type RouteModule = { GET: Handler; PUT: Handler; POST: Handler; DELETE: Handler };
type StateBody = { background: { type: "preset"; key: string } | { type: "image"; url: string } | null; error?: string };

const ORIGIN = "http://127.0.0.1";
const MAX = 100 * 1024 * 1024;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-t11-bg-"));
process.env.ATTACHMENT_DIR = dir;

let route: RouteModule;
let me = "", other = "", admin = "", bot = "", inactive = "";

// ── 样例图片 ──
const chunk = (type: string, data: Buffer = Buffer.alloc(0)) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
  return out;
};
const ihdr = (w: number, h: number) => {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w, 0);
  b.writeUInt32BE(h, 4);
  b.set([8, 2, 0, 0, 0], 8);
  return chunk("IHDR", b);
};
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pixels = chunk("IDAT", deflateSync(Buffer.alloc((2 * 3 + 1) * 2, 0x7f)));
const PNG = Buffer.concat([PNG_SIG, ihdr(2, 2), pixels, chunk("IEND")]);
const APNG = Buffer.concat([PNG_SIG, ihdr(2, 2), chunk("acTL", Buffer.alloc(8, 1)), pixels, chunk("IEND")]);
const segment = (marker: number, data: number[]) => Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff, ...data]);
const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
  segment(0xc0, [8, 0, 2, 0, 2, 1, 1, 0x11, 0]),
  segment(0xda, [1, 1, 0, 0, 63, 0]),
  Buffer.from([0x12, 0x34, 0xff, 0xd9]),
]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([32, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(24)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

// ── 调用 ──
async function call(method: keyof RouteModule, as: string | null, target: string, init: { body?: BodyInit; headers?: Record<string, string>; query?: string; origin?: string | null } = {}) {
  setSessionUser(as);
  try {
    const headers: Record<string, string> = { host: "127.0.0.1", ...(method === "GET" || init.origin === null ? {} : { origin: init.origin ?? ORIGIN }), ...init.headers };
    const req = new NextRequest(`${ORIGIN}/api/users/${encodeURIComponent(target)}/background${init.query ?? ""}`, { method, headers, body: init.body, ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}) } as never);
    return await route[method](req, { params: Promise.resolve({ id: target }) });
  } finally {
    setSessionUser(null);
  }
}
const upload = (as: string | null, target: string, bytes: Buffer, name: string, type: string) =>
  call("POST", as, target, { body: new Uint8Array(bytes), headers: { "content-type": type, "content-length": String(bytes.length) }, query: `?name=${encodeURIComponent(name)}` });
const preset = (as: string | null, target: string, key: string) => call("PUT", as, target, { body: JSON.stringify({ preset: key }), headers: { "content-type": "application/json" } });
const stored = (id: string) => db.user.findUniqueOrThrow({ where: { id }, select: { profileBgType: true, profileBgValue: true, profileBgMime: true } });
const files = () => (fs.existsSync(path.join(dir, "profile-backgrounds")) ? fs.readdirSync(path.join(dir, "profile-backgrounds")) : []);

before(async () => {
  route = await loadModule<RouteModule>("@/app/api/users/[id]/background/route", ["GET", "PUT", "POST", "DELETE"]);
  const role = await db.role.create({ data: { key: "t11-bg", name: "成员", permissions: JSON.stringify([]), permVersion: 2 } });
  const adminRole = await db.role.create({ data: { key: "t11-bg-admin", name: "管理员", permissions: JSON.stringify(["admin"]), permVersion: 2 } });
  const mk = async (key: string, extra: object = {}, roleId = role.id) => (await db.user.create({ data: { email: `${key}@t11bg.test`, name: key, passwordHash: "x", roleId, ...extra } })).id;
  me = await mk("me");
  other = await mk("other");
  admin = await mk("admin", {}, adminRole.id);
  bot = await mk("bot", { isBot: true });
  inactive = await mk("inactive", { active: false });
});
after(async () => {
  await drainAfterTasks();
  await db.$disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("T11 个性化背景：谁能改", () => {
  it("未登录 401；改别人的（包括管理员、机器人、不存在的人）一律 403，且什么都没变", async () => {
    assert.equal((await preset(null, me, "mist")).status, 401);
    for (const [as, target] of [[other, me], [admin, me], [me, bot], [me, "nobody"]] as const) {
      assert.equal((await preset(as, target, "mist")).status, 403, `${as} → ${target} PUT`);
      assert.equal((await upload(as, target, PNG, "a.png", "image/png")).status, 403, `${as} → ${target} POST`);
      assert.equal((await call("DELETE", as, target)).status, 403, `${as} → ${target} DELETE`);
    }
    assert.deepEqual(await stored(me), { profileBgType: null, profileBgValue: null, profileBgMime: null });
    assert.deepEqual(files(), []);
  });

  it("跨站请求被拒绝：来源不同或缺少 Origin", async () => {
    for (const origin of ["https://evil.example", null]) {
      const res = await call("PUT", me, me, { body: JSON.stringify({ preset: "mist" }), headers: { "content-type": "application/json" }, origin });
      assert.equal(res.status, 403);
    }
    assert.equal((await stored(me)).profileBgType, null);
  });
});

describe("T11 个性化背景：预设", () => {
  it("本人保存预设后同事能看到同一个预设；未知预设 400", async () => {
    const res = await preset(me, me, "dusk");
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as StateBody).background, { type: "preset", key: "dusk" });
    const { profileBackgroundOf } = await loadModule<{ profileBackgroundOf: (u: unknown) => unknown }>("@/lib/profile-background/model", ["profileBackgroundOf"]);
    assert.deepEqual(profileBackgroundOf({ id: me, ...(await stored(me)) }), { type: "preset", key: "dusk" });
    assert.equal((await call("GET", other, me)).status, 404, "预设没有图片文件");
    for (const bad of ["nope", "", "__proto__"]) assert.equal((await preset(me, me, bad)).status, 400, bad);
    assert.equal((await stored(me)).profileBgValue, "dusk");
  });
});

describe("T11 个性化背景：上传校验", () => {
  it("SVG / TXT / WebP / 动图 / 假文件头 / 扩展名与类型不一致 / 残缺图片一律 400，不留文件", async () => {
    const before = await stored(me);
    const cases: [string, Buffer, string, string][] = [
      ["SVG", SVG, "a.svg", "image/svg+xml"],
      ["SVG 伪装成 PNG", SVG, "a.png", "image/png"],
      ["文本", Buffer.from("hello world, plain text"), "a.txt", "text/plain"],
      ["文本伪装成 JPG", Buffer.from("hello world, plain text"), "a.jpg", "image/jpeg"],
      ["WebP", WEBP, "a.webp", "image/webp"],
      ["WebP 伪装成 PNG", WEBP, "a.png", "image/png"],
      ["GIF 伪装成 JPG", Buffer.from("GIF89a" + "x".repeat(40)), "a.jpg", "image/jpeg"],
      ["动态 PNG", APNG, "a.png", "image/png"],
      ["只有文件头的 PNG", Buffer.concat([PNG_SIG, Buffer.from("<script>alert(1)</script>")]), "a.png", "image/png"],
      ["缺像素数据的 PNG", Buffer.concat([PNG_SIG, ihdr(2, 2), chunk("IEND")]), "a.png", "image/png"],
      ["截断的 PNG", PNG.subarray(0, PNG.length - 16), "a.png", "image/png"],
      ["只有文件头的 JPG", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("<svg onload=alert(1)>")]), "a.jpg", "image/jpeg"],
      ["PNG 内容配 .jpg", PNG, "a.jpg", "image/jpeg"],
      ["PNG 内容配 image/jpeg", PNG, "a.png", "image/jpeg"],
      ["扩展名不对", PNG, "a.png.exe", "image/png"],
      ["没有扩展名", PNG, "png", "image/png"],
      ["没有文件名", PNG, "", "image/png"],
      ["空文件", Buffer.alloc(0), "a.png", "image/png"],
    ];
    for (const [label, bytes, name, type] of cases) {
      const res = await upload(me, me, bytes, name, type);
      assert.equal(res.status, 400, `${label}：${await res.clone().text()}`);
      assert.ok(((await res.json()) as StateBody).error, `${label} 应说明原因`);
    }
    assert.deepEqual(await stored(me), before);
    assert.deepEqual(files(), []);
  });

  it("声明超过 100 MB 直接 413，不读请求体", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { pulled += 1; c.enqueue(new Uint8Array(1024)); } }, { highWaterMark: 0 });
    const res = await call("POST", me, me, { body, headers: { "content-type": "image/png", "content-length": String(MAX + 1) }, query: "?name=a.png" });
    assert.equal(res.status, 413);
    assert.equal(pulled, 0);
    assert.deepEqual(files(), []);
  });

  it("没声明长度但实际超过 100 MB：读到上限就停并返回 413，临时文件清掉", async () => {
    const block = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent === 0) c.enqueue(new Uint8Array(PNG.subarray(0, PNG.length - 12)));
        else c.enqueue(block);
        sent += 1;
        if (sent > 160) c.close();
      },
    }, { highWaterMark: 0 });
    const res = await call("POST", me, me, { body, headers: { "content-type": "image/png" }, query: "?name=a.png" });
    assert.equal(res.status, 413);
    assert.ok(sent < 110, `读到上限就该停，实际读了 ${sent} MB`);
    assert.deepEqual(files(), []);
  });

  it("上传中途断开：不改设置、不留临时文件", async () => {
    const before = await stored(me);
    let n = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (n++ === 0) c.enqueue(new Uint8Array(PNG.subarray(0, 40))); else c.error(new Error("aborted")); } });
    const res = await call("POST", me, me, { body, headers: { "content-type": "image/png" }, query: "?name=a.png" });
    assert.ok(res.status >= 400);
    assert.deepEqual(await stored(me), before);
    assert.deepEqual(files(), []);
  });
});

describe("T11 个性化背景：图片", () => {
  it("上传 PNG 后同事能读到原图：类型、长度、缓存头、ETag / 304；返回与库里都没有磁盘路径和 base64", async () => {
    const res = await upload(me, me, PNG, "我的背景.PNG", "image/png");
    assert.equal(res.status, 200, await res.clone().text());
    const text = await res.text();
    const bg = (JSON.parse(text) as StateBody).background;
    assert.ok(bg?.type === "image");
    assert.ok(bg.url.startsWith(`/api/users/${me}/background?v=`), bg.url);
    assert.ok(!text.includes(dir) && !text.includes("profile-backgrounds"), "不外露磁盘路径");
    const row = await stored(me);
    assert.deepEqual([row.profileBgType, row.profileBgMime], ["image", "image/png"]);
    assert.match(row.profileBgValue!, /^[0-9a-f-]{36}$/, "库里只存文件键");
    assert.deepEqual(files(), [row.profileBgValue]);

    const got = await call("GET", other, me, { query: bg.url.slice(bg.url.indexOf("?")) });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.equal(got.headers.get("content-length"), String(PNG.length));
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.match(got.headers.get("cache-control") ?? "", /private.*max-age=\d+/);
    const etag = got.headers.get("etag");
    assert.ok(etag);
    assert.ok(got.body instanceof ReadableStream);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);

    const cached = await call("GET", other, me, { headers: { "if-none-match": etag } });
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), "");
    const plain = await call("GET", other, me);
    assert.match(plain.headers.get("cache-control") ?? "", /no-cache/, "不带版本号的地址每次都要核对");
    await plain.body?.cancel();
    assert.equal((await call("GET", null, me)).status, 401, "未登录读不到");
  });

  it("换成 JPG：旧文件删掉，版本号变化；.jpeg 扩展名同样可用", async () => {
    const old = (await stored(me)).profileBgValue!;
    const res = await upload(me, me, JPG, "b.jpeg", "image/jpeg");
    assert.equal(res.status, 200, await res.clone().text());
    const row = await stored(me);
    assert.equal(row.profileBgMime, "image/jpeg");
    assert.notEqual(row.profileBgValue, old);
    assert.deepEqual(files(), [row.profileBgValue]);
    const got = await call("GET", other, me);
    assert.equal(got.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), JPG);
  });

  it("恰好 100 MB 的图片可以上传", async () => {
    const pad = MAX - PNG.length;
    const big = [PNG.subarray(0, PNG.length - 12), chunk("teXt", Buffer.alloc(pad - 12)), chunk("IEND")];
    assert.equal(big.reduce((n, b) => n + b.length, 0), MAX);
    const parts = big.flatMap((b) => Array.from({ length: Math.ceil(b.length / 4194304) }, (_, i) => b.subarray(i * 4194304, (i + 1) * 4194304)));
    const body = new ReadableStream<Uint8Array>({ pull(c) { const p = parts.shift(); if (p) c.enqueue(new Uint8Array(p)); else c.close(); } }, { highWaterMark: 0 });
    const res = await call("POST", me, me, { body, headers: { "content-type": "image/png", "content-length": String(MAX) }, query: "?name=big.png" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(fs.statSync(path.join(dir, "profile-backgrounds", (await stored(me)).profileBgValue!)).size, MAX);
  });

  it("清除后恢复默认：设置清空、文件删除、同事读到 404；从图片换成预设也会删掉文件", async () => {
    assert.equal((await call("DELETE", me, me)).status, 200);
    assert.deepEqual(await stored(me), { profileBgType: null, profileBgValue: null, profileBgMime: null });
    assert.deepEqual(files(), []);
    assert.equal((await call("GET", other, me)).status, 404);
    assert.equal((await call("DELETE", me, me)).status, 200, "重复清除不报错");

    assert.equal((await upload(me, me, PNG, "a.png", "image/png")).status, 200);
    assert.equal(files().length, 1);
    assert.equal((await preset(me, me, "mist")).status, 200);
    assert.deepEqual(files(), []);
  });

  it("库里的文件键被改成路径也读不到目录外的文件；停用账号与机器人的背景读不到", async () => {
    fs.writeFileSync(path.join(dir, "secret.png"), PNG);
    for (const value of ["../secret.png", "..\\secret.png", path.join(dir, "secret.png")]) {
      await db.user.update({ where: { id: me }, data: { profileBgType: "image", profileBgValue: value, profileBgMime: "image/png" } });
      assert.equal((await call("GET", other, me)).status, 404, value);
    }
    await db.user.update({ where: { id: me }, data: { profileBgType: null, profileBgValue: null, profileBgMime: null } });
    for (const id of [inactive, bot, "nobody", "../../etc/passwd"]) assert.equal((await call("GET", other, id)).status, 404, id);
  });
});

describe("T11 个性化背景：大文件不经过会整份缓冲的 proxy", () => {
  it("proxy 的匹配规则放过背景接口，其余接口照旧要登录", async () => {
    const { config } = await loadModule<{ config: { matcher: string[] } }>("@/proxy", ["config"]);
    const matched = (p: string) => config.matcher.some((m) => new RegExp(`^${m}$`).test(p));
    assert.equal(matched("/api/users/abc123/background"), false);
    assert.equal(matched("/api/appearance/default"), false);
    assert.equal(matched("/api/appearance/abc123"), false);
    assert.equal(matched("/api/appearance/abc123/other"), true);
    for (const p of ["/api/users/abc123/background/x", "/api/users/background", "/api/users/a/b/background", "/api/docs/attachments", "/contacts", "/"]) assert.equal(matched(p), true, p);
  });
});

it("全局背景独立授权、逐级回落和图片校验", async () => {
  const original = route;
  await preset(me, me, "sand");
  const card = await stored(me);
  try {
    route = await loadModule<RouteModule>("@/app/api/appearance/[id]/route", ["GET", "PUT", "POST", "DELETE"]);
    const { appearance } = await import("@/lib/profile-background/appearance");
    const active = async () => (await appearance(me)).active;
    assert.equal(await active(), "white");
    assert.equal((await call("GET", null, "default")).status, 401);
    assert.equal((await call("DELETE", me, "default")).status, 403);
    assert.equal((await upload(me, "default", PNG, "x.png", "image/png")).status, 403);
    assert.equal((await preset(me, "default", "mist")).status, 403);
    assert.equal((await upload(admin, "default", PNG, "x.png", "image/png")).status, 200);
    const shared = await call("GET", me, "default");
    assert.deepEqual(Buffer.from(await shared.arrayBuffer()), PNG);
    assert.match(shared.headers.get("cache-control")!, /private/);
    assert.equal((await upload(me, me, PNG, "x.svg", "image/png")).status, 400);
    assert.equal((await upload(me, me, PNG, "x.jpg", "image/jpeg")).status, 400);
    assert.equal((await preset(admin, me, "mist")).status, 403);
    assert.equal((await preset(admin, "default", "mist")).status, 200);
    assert.equal(await active(), "mist");
    await preset(me, me, "white");
    await preset(admin, "default", "pine");
    assert.equal(await active(), "white");
    await call("DELETE", me, me);
    assert.equal(await active(), "pine");
    for (const bytes of [SVG, WEBP, APNG, PNG_SIG]) assert.equal((await upload(me, me, bytes, "x.png", "image/png")).status, 400);
    assert.equal((await call("POST", me, me, { headers: { "content-length": String(MAX + 1) } })).status, 413);
    for (const [bytes, ext, mime] of [[PNG,"png","image/png"],[JPG,"jpg","image/jpeg"]] as const) {
      assert.equal((await upload(me, me, bytes, "x."+ext, mime)).status, 200);
      assert.equal((await call("GET", other, me)).status, 403);
      const image = await call("GET", me, me);
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
      assert.equal((await call("GET", me, me, {headers: {"if-none-match": image.headers.get("etag")!}})).status, 304);
    }
    assert.deepEqual(await stored(me), card);
  } finally { route = original; }
});
