// 检查更新、通知去重、权限矩阵与一键更新：真实路由 + 隔离库 + 本机假仓库 / 假更新器
import "./setup-db";
import { callRoute, RealtimeCapture, type V5User } from "../orca/v5-harness";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { checkForUpdate, getUpdateStatus, hasUpdateFor, nextCheckDelay } from "@/lib/update/service";
import { updateCheckIntervalMs } from "@/lib/update/config";
import type { UpdateStatus } from "@/lib/update/shared";
import { GET as statusRoute } from "@/app/api/settings/update/route";
import { POST as checkRoute } from "@/app/api/settings/update/check/route";
import { POST as applyRoute } from "@/app/api/settings/update/apply/route";

const OLD = "1111111111111111111111111111111111111111";
const NEW = "2222222222222222222222222222222222222222";
const NEWER = "3333333333333333333333333333333333333333";
const GHCR_PAT = "ghp_secret_for_service_test";
const UPDATER_TOKEN = "updater-secret-for-service-test";
const sha = (c: string) => `sha256:${c.repeat(64)}`;

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** 单平台镜像的假仓库；needToken 时按 Bearer 流程校验 */
class FakeRegistry {
  revision: string | null = NEW;
  created: string | null = "2026-12-28T10:00:00Z";
  digest = "a";
  status = 200;
  manifestReads = 0;
  url = "";
  server!: Server;
  constructor(readonly password: string | null) {}
  async start() {
    ({ server: this.server, url: this.url } = await listen((req, res) => void this.handle(req, res)));
    return this;
  }
  async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, this.url);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v2/token") {
      const [, password] = Buffer.from(String(req.headers.authorization ?? "").replace("Basic ", ""), "base64").toString().split(":");
      return password === this.password ? json(200, { token: "ok" }) : json(401, { errors: [{ message: "registry-401-body" }] });
    }
    if (this.password !== null && req.headers.authorization !== "Bearer ok") {
      return json(401, { errors: [{ message: "registry-401-body" }] }, { "www-authenticate": `Bearer realm="${this.url}/v2/token",service="container_registry",scope="*"` });
    }
    if (this.status !== 200) return json(this.status, { message: "registry-error-body" });
    if (url.pathname.includes("/manifests/")) {
      this.manifestReads++;
      return json(200, { mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: sha("c"), size: 500 } }, { "docker-content-digest": sha(this.digest) });
    }
    const labels = this.revision
      ? { "org.opencontainers.image.revision": this.revision, "org.opencontainers.image.version": "0.1.9", ...(this.created ? { "org.opencontainers.image.created": this.created } : {}) }
      : {};
    return json(200, { config: { Labels: labels } });
  }
}

let ghcr: FakeRegistry;
let forgejo: FakeRegistry;
let updater: { server: Server; url: string };
let updaterMode: "accept" | "drop" | "unauthorized" | "busy" = "accept";
let updaterCalls: { method?: string; url?: string; auth?: string }[] = [];
let realtime: RealtimeCapture;
let admin: V5User;
let appsAdmin: V5User;
let member: V5User;
let inactiveAdmin: V5User;

async function user(name: string, permissions: string[], active = true): Promise<V5User> {
  const role = await db.role.create({ data: { key: name, name, permissions: JSON.stringify(permissions), permVersion: 2 } });
  return (await db.user.create({ data: { email: `${name}@test.local`, name, passwordHash: "x", roleId: role.id, active } })) as unknown as V5User;
}

const setEnv = (values: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

before(async () => {
  [ghcr, forgejo] = await Promise.all([new FakeRegistry(GHCR_PAT).start(), new FakeRegistry(null).start()]);
  updater = await listen((req, res) => {
    updaterCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (updaterMode === "drop") return void req.socket.destroy();
    res.writeHead({ accept: 202, unauthorized: 401, busy: 429 }[updaterMode]);
    res.end(updaterMode === "unauthorized" ? "updater-401-body" : undefined);
  });
  realtime = await RealtimeCapture.start();
  admin = await user("update-super", ["admin"]);
  appsAdmin = await user("update-apps", ["settings:apps"]);
  member = await user("update-member", ["docs:view", "settings:audit"]);
  inactiveAdmin = await user("update-left", ["admin"], false);
});

after(async () => {
  await db.$disconnect();
  for (const s of [ghcr.server, forgejo.server, updater.server]) {
    s.closeAllConnections();
    s.close();
  }
  await realtime.close();
});

beforeEach(async () => {
  await db.imageUpdateState.deleteMany();
  await db.notification.deleteMany();
  Object.assign(ghcr, { revision: NEW, created: "2026-12-28T10:00:00Z", digest: "a", status: 200, manifestReads: 0 });
  Object.assign(forgejo, { revision: NEW, created: "2026-12-28T10:00:00Z", digest: "a", status: 200, manifestReads: 0 });
  updaterCalls = [];
  updaterMode = "accept";
  setEnv({
    OA_IMAGE_COMMIT: OLD,
    OA_IMAGE_VERSION: "0.1.8",
    OA_IMAGE_BUILT_AT: "2026-12-20T10:00:00Z",
    OA_UPDATE_GHCR_IMAGE: `${ghcr.url}/mimoxh/oa-suite:latest`,
    OA_UPDATE_GHCR_USER: "mimoxh",
    OA_UPDATE_GHCR_TOKEN: GHCR_PAT,
    OA_UPDATE_FORGEJO_IMAGE: `${forgejo.url}/mimox/oa-suite:latest`,
    OA_UPDATER_URL: updater.url,
    OA_UPDATER_TOKEN: UPDATER_TOKEN,
  });
});

afterEach(() => setEnv({ OA_IMAGE_COMMIT: undefined }));

const post = (as: V5User | null, handler: Parameters<typeof callRoute>[1], path: string, origin = "http://127.0.0.1") =>
  callRoute<UpdateStatus & { error?: string }>(as, handler, { url: `/api/settings/update/${path}`, method: "POST", headers: { origin, host: "127.0.0.1" } });
const get = (as: V5User | null) => callRoute<UpdateStatus>(as, statusRoute, { url: "/api/settings/update" });

describe("检查更新", () => {
  it("GHCR 有新 revision → 有新版本，来源 GHCR，不访问 Forgejo", async () => {
    const s = await checkForUpdate();
    assert.equal(s.state, "available");
    assert.equal(s.source, "GHCR");
    assert.deepEqual(s.latest, { version: "0.1.9", commit: NEW, builtAt: "2026-12-28T10:00:00Z" });
    assert.equal(forgejo.manifestReads, 0);
  });

  it("revision 相同时，重新打 tag 导致 digest 变化也不算新版本；支持短提交号", async () => {
    ghcr.revision = OLD;
    assert.equal((await checkForUpdate()).state, "latest");
    ghcr.digest = "f";
    assert.equal((await checkForUpdate()).state, "latest");
    process.env.OA_IMAGE_COMMIT = OLD.slice(0, 7);
    assert.equal((await getUpdateStatus()).state, "latest");
  });

  it("远端构建时间早于当前镜像（某一源漏推）时不提示更新", async () => {
    ghcr.created = "2026-12-01T00:00:00Z";
    assert.equal((await checkForUpdate()).state, "latest");
  });

  it("远端没有 revision：首次只记基准，digest 变化才提示；有 revision 但当前版本未知时不猜", async () => {
    ghcr.revision = null;
    assert.equal((await checkForUpdate()).state, "unknown");
    assert.equal((await checkForUpdate()).state, "unknown");
    ghcr.digest = "f";
    assert.equal((await checkForUpdate()).state, "available");
    ghcr.revision = NEW;
    process.env.OA_IMAGE_COMMIT = "unknown";
    assert.equal((await checkForUpdate()).updateAvailable, false);
  });

  it("未配 PAT、PAT 失效、GHCR 断网时回退 Forgejo", async () => {
    for (const env of [{ OA_UPDATE_GHCR_TOKEN: undefined }, { OA_UPDATE_GHCR_TOKEN: "expired-pat" }, { OA_UPDATE_GHCR_TOKEN: GHCR_PAT, OA_UPDATE_GHCR_IMAGE: "http://127.0.0.1:1/mimoxh/oa-suite:latest" }]) {
      setEnv(env);
      const s = await checkForUpdate();
      assert.equal(s.source, "Forgejo", JSON.stringify(env));
      assert.equal(s.state, "available");
    }
  });

  it("两个源都失败：保留已知的新版本，响应与日志没有令牌和仓库响应正文", async () => {
    await checkForUpdate();
    ghcr.status = 500;
    setEnv({ OA_UPDATE_GHCR_TOKEN: "expired-pat" });
    forgejo.status = 500;
    const logs: string[] = [];
    const original = { error: console.error, warn: console.warn, log: console.log };
    for (const k of ["error", "warn", "log"] as const) console[k] = (...a: unknown[]) => void logs.push(a.map((x) => (x instanceof Error ? `${x.stack}${JSON.stringify(x)}` : String(x))).join(" "));
    let text: string;
    try {
      text = (await post(admin, checkRoute, "check")).text;
    } finally {
      Object.assign(console, original);
    }
    const s = JSON.parse(text) as UpdateStatus;
    assert.equal(s.state, "available");
    assert.match(s.error ?? "", /GHCR.+Forgejo/);
    for (const secret of ["expired-pat", UPDATER_TOKEN, "registry-401-body", "registry-error-body"]) assert.ok(!text.includes(secret) && !logs.join("\n").includes(secret), secret);

    await db.imageUpdateState.deleteMany();
    assert.equal((await checkForUpdate()).state, "error");
  });

  it("没有任何可用的源 → 未配置，不发请求", async () => {
    setEnv({ OA_UPDATE_GHCR_TOKEN: undefined, OA_UPDATE_FORGEJO_IMAGE: undefined });
    assert.equal((await checkForUpdate()).state, "unconfigured");
    assert.equal(ghcr.manifestReads + forgejo.manifestReads, 0);
  });

  it("并发检查合并成一次；读状态只读库", async () => {
    const all = await Promise.all([checkForUpdate(), checkForUpdate(), checkForUpdate()]);
    assert.ok(all.every((s) => s.state === "available"));
    assert.equal(ghcr.manifestReads, 1);
    await get(admin);
    assert.equal(ghcr.manifestReads, 1);
  });

  it("定时检查：镜像里默认 6 小时，可调可关；没有镜像信息的开发 / 测试 / 桌面环境不启动", () => {
    const h = 3_600_000;
    const image = { NODE_ENV: "production", OA_IMAGE_COMMIT: OLD };
    assert.equal(updateCheckIntervalMs(image), 6 * h);
    assert.equal(updateCheckIntervalMs({ ...image, OA_UPDATE_CHECK_INTERVAL_HOURS: "12" }), 12 * h);
    assert.equal(updateCheckIntervalMs({ ...image, OA_UPDATE_CHECK_INTERVAL_HOURS: "0" }), 0);
    assert.equal(updateCheckIntervalMs({ ...image, OA_UPDATE_CHECK_INTERVAL_HOURS: "abc" }), 6 * h);
    assert.equal(updateCheckIntervalMs({ ...image, OA_UPDATE_CHECK_INTERVAL_HOURS: "0.001" }), h);
    assert.equal(updateCheckIntervalMs({ NODE_ENV: "production" }), 0);
    assert.equal(updateCheckIntervalMs({ ...image, NODE_ENV: "development" }), 0);
    assert.equal(updateCheckIntervalMs({ NODE_ENV: "development", OA_UPDATE_CHECK_INTERVAL_HOURS: "1" }), h);
    assert.equal(nextCheckDelay(null, 6 * h, 0), 60_000);
    assert.equal(nextCheckDelay(new Date(0), 6 * h, 2 * h), 4 * h);
    assert.equal(nextCheckDelay(new Date(0), 6 * h, 9 * h), 60_000);
  });
});

describe("权限矩阵", () => {
  it("未登录 401、普通成员 403、settings:apps 与超管可用", async () => {
    await checkForUpdate();
    for (const call of [get, (u: V5User | null) => post(u, checkRoute, "check"), (u: V5User | null) => post(u, applyRoute, "apply")]) {
      assert.equal((await call(null)).status, 401);
      const denied = await call(member);
      assert.equal(denied.status, 403);
      assert.ok(!denied.text.includes(NEW.slice(0, 7)));
    }
    assert.equal(updaterCalls.length, 0);
    for (const u of [admin, appsAdmin]) {
      assert.equal((await get(u)).status, 200);
      assert.equal((await post(u, checkRoute, "check")).status, 200);
    }
  });

  it("写接口拒绝跨站请求", async () => {
    await checkForUpdate();
    assert.equal((await post(admin, checkRoute, "check", "https://evil.example.com")).status, 403);
    assert.equal((await post(admin, applyRoute, "apply", "https://evil.example.com")).status, 403);
    assert.equal(updaterCalls.length, 0);
  });

  it("侧栏提示点只给有权限的人", async () => {
    await checkForUpdate();
    assert.equal(await hasUpdateFor(["admin"]), true);
    assert.equal(await hasUpdateFor(["settings:apps"]), true);
    assert.equal(await hasUpdateFor(["settings:audit", "docs:view"]), false);
  });
});

describe("管理员通知", () => {
  const notified = async () => (await db.notification.findMany({ select: { userId: true, title: true, link: true }, orderBy: { createdAt: "asc" } }));

  it("同一 revision 只通知一次在职管理员，新 revision 再通知；普通成员没有通知", async () => {
    await Promise.all([checkForUpdate(), checkForUpdate()]);
    await checkForUpdate();
    setEnv({ OA_UPDATE_GHCR_TOKEN: undefined });
    await checkForUpdate();
    let rows = await notified();
    assert.deepEqual(rows.map((r) => r.userId).sort(), [admin.id, appsAdmin.id].sort());
    assert.ok(rows.every((r) => r.link === "/settings/update" && r.title.includes(NEW.slice(0, 7))));
    assert.ok(!rows.some((r) => r.userId === member.id || r.userId === inactiveAdmin.id));

    forgejo.revision = NEWER;
    await checkForUpdate();
    rows = await notified();
    assert.equal(rows.length, 4);
    assert.ok(realtime.items.some((i) => i.event.type === "notification.new"), "在线管理员实时收到");
  });

  it("已是最新时不通知", async () => {
    ghcr.revision = OLD;
    await checkForUpdate();
    assert.equal((await notified()).length, 0);
  });
});

describe("一键更新", () => {
  it("未配置更新器 → 503 与指引，不改状态", async () => {
    await checkForUpdate();
    for (const env of [{ OA_UPDATER_TOKEN: undefined }, { OA_UPDATER_TOKEN: UPDATER_TOKEN, OA_UPDATER_URL: undefined }, { OA_UPDATER_URL: "file:///var/run/docker.sock" }]) {
      setEnv(env);
      const r = await post(admin, applyRoute, "apply");
      assert.equal(r.status, 503);
      assert.match(r.body.error!, /bash update-oa\.sh/);
      assert.match(r.body.error!, /↑/);
      assert.equal((await getUpdateStatus()).updaterConfigured, false);
    }
    assert.equal(updaterCalls.length, 0);
    assert.equal((await getUpdateStatus()).state, "available");
  });

  it("带 Bearer 调用内部地址，用异步模式；返回 updating，并记审计", async () => {
    await checkForUpdate();
    const r = await post(appsAdmin, applyRoute, "apply");
    assert.equal(r.status, 202);
    assert.equal(r.body.state, "updating");
    // 同步模式的更新跟着请求走，OA 容器一停连接就断；异步模式在更新器自己的生命周期里执行
    assert.deepEqual(updaterCalls, [{ method: "POST", url: "/v1/update?async=true", auth: `Bearer ${UPDATER_TOKEN}` }]);
    assert.ok(!r.text.includes(UPDATER_TOKEN));
    assert.equal(await db.auditLog.count({ where: { entityType: "image_update", userId: appsAdmin.id } }), 1);
  });

  it("连点与并发只触发一次", async () => {
    await checkForUpdate();
    const all = await Promise.all([post(admin, applyRoute, "apply"), post(appsAdmin, applyRoute, "apply")]);
    all.push(await post(admin, applyRoute, "apply"));
    assert.deepEqual(all.map((r) => [r.status, r.body.state]), Array(3).fill([202, "updating"]));
    assert.equal(updaterCalls.length, 1);
  });

  it("连接中途断开、更新器正忙都算更新中", async () => {
    for (const mode of ["drop", "busy"] as const) {
      await db.imageUpdateState.deleteMany();
      await checkForUpdate();
      updaterMode = mode;
      const r = await post(admin, applyRoute, "apply");
      assert.deepEqual([r.status, r.body.state], [202, "updating"], mode);
    }
  });

  it("更新器没启动或令牌不一致 → 502，状态恢复，可以重试", async () => {
    await checkForUpdate();
    updaterMode = "unauthorized";
    const denied = await post(admin, applyRoute, "apply");
    assert.equal(denied.status, 502);
    assert.ok(!denied.text.includes("updater-401-body"));
    setEnv({ OA_UPDATER_URL: "http://127.0.0.1:1" });
    assert.equal((await post(admin, applyRoute, "apply")).status, 502);
    assert.equal((await getUpdateStatus()).state, "available");
  });

  it("已是最新时拒绝，不调用更新器", async () => {
    ghcr.revision = OLD;
    await checkForUpdate();
    assert.equal((await post(admin, applyRoute, "apply")).status, 409);
    assert.equal(updaterCalls.length, 0);
  });

  it("新容器启动后（提交号变了）立即显示已是最新；旧容器超时后退出更新中", async () => {
    await checkForUpdate();
    await post(admin, applyRoute, "apply");
    setEnv({ OA_IMAGE_COMMIT: NEW, OA_IMAGE_BUILT_AT: "2026-12-28T10:00:00Z" });
    assert.equal((await getUpdateStatus()).state, "latest");
    setEnv({ OA_IMAGE_COMMIT: OLD, OA_IMAGE_BUILT_AT: "2026-12-20T10:00:00Z" });
    assert.equal((await getUpdateStatus()).state, "updating");
    await db.imageUpdateState.updateMany({ data: { updatingSince: new Date(Date.now() - 11 * 60_000) } });
    assert.equal((await getUpdateStatus()).state, "available");
  });
});
