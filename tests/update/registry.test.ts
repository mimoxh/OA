// Registry V2 读取：用注入的 fetch 模拟 ghcr.io，断言实际发出的请求与凭据去向
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseImageRef, readRemoteImage, RegistryError } from "@/lib/update/registry";

const PAT = "ghp_readonly_secret_token";
const REV = "a97928b9f0a33871e0b3b868aca44b85cd122b37";
const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const sha = (c: string) => `sha256:${c.repeat(64)}`;

type Call = { url: string; auth: string | null; redirect: string | undefined };

/** 与真实 GHCR 相同的流程：401 质询 → /token 换 Bearer → index → amd64 manifest → config blob（跳转到 CDN） */
function ghcr(over: { labels?: Record<string, string> | null; realm?: string; blobLocation?: string; index?: unknown } = {}) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url, auth, redirect: init?.redirect });
    const u = new URL(url);
    if (u.host === "ghcr.io" && u.pathname === "/token") {
      const ok = auth === `Basic ${Buffer.from(`mimoxh:${PAT}`).toString("base64")}`;
      return ok ? Response.json({ token: "bearer-1" }) : new Response(`denied ${auth}`, { status: 403 });
    }
    if (u.host === "ghcr.io") {
      if (auth !== "Bearer bearer-1") {
        return new Response("secret-401-body", {
          status: 401,
          headers: { "www-authenticate": `Bearer realm="${over.realm ?? "https://ghcr.io/token"}",service="ghcr.io",scope="repository:user/image:pull"` },
        });
      }
      if (u.pathname.endsWith("/manifests/latest")) {
        return Response.json(
          over.index ?? {
            mediaType: INDEX,
            manifests: [
              { digest: sha("e"), mediaType: MANIFEST, platform: { os: "unknown", architecture: "unknown" } },
              { digest: sha("b"), mediaType: MANIFEST, platform: { os: "linux", architecture: "arm64" } },
              { digest: sha("a"), mediaType: MANIFEST, platform: { os: "linux", architecture: "amd64" } },
            ],
          },
          { headers: { "content-type": INDEX, "docker-content-digest": sha("9") } },
        );
      }
      if (u.pathname.endsWith(`/manifests/${sha("a")}`)) {
        return Response.json({ mediaType: MANIFEST, config: { digest: sha("c"), size: 900 } }, { headers: { "content-type": MANIFEST } });
      }
      if (u.pathname.endsWith(`/blobs/${sha("c")}`)) {
        return new Response(null, { status: 307, headers: { location: over.blobLocation ?? "https://pkg-containers.githubusercontent.com/blob?sig=1" } });
      }
    }
    if (u.host === "pkg-containers.githubusercontent.com") {
      const labels = over.labels === undefined ? { "org.opencontainers.image.revision": REV, "org.opencontainers.image.version": "0.1.9", "org.opencontainers.image.created": "2026-12-28T10:00:00Z" } : over.labels;
      return Response.json({ config: { Labels: labels } });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { calls, fetchFn };
}

const ref = parseImageRef("ghcr.io/mimoxh/oa-suite:latest")!;
const creds = { username: "mimoxh", token: PAT };

describe("镜像地址解析", () => {
  it("默认 https，端口不当成 tag，http 必须显式写出", () => {
    assert.deepEqual(parseImageRef("ghcr.io/mimoxh/oa-suite"), { origin: "https://ghcr.io", repository: "mimoxh/oa-suite", tag: "latest" });
    assert.deepEqual(parseImageRef("http://192.168.124.220:3000/mimox/oa-suite:0.1.9"), {
      origin: "http://192.168.124.220:3000",
      repository: "mimox/oa-suite",
      tag: "0.1.9",
    });
    assert.equal(parseImageRef("192.168.1.20:3000/myorg/oa-suite")?.origin, "https://192.168.1.20:3000");
  });

  it("拒绝没有仓库主机、带账号、路径穿越与其他协议的地址", () => {
    for (const bad of ["", "oa-suite:latest", "https://user:pw@ghcr.io/a/b", "ghcr.io/../v2/x", "file:///etc/passwd", "ghcr.io/A/B", "ghcr.io/a/b?x=1"]) {
      assert.equal(parseImageRef(bad), null, bad);
    }
  });
});

describe("Registry V2 读取远端 revision", () => {
  it("401 → 用 PAT 换 Bearer → index → amd64 → config 里的 revision（忽略 attestation 与 arm64）", async () => {
    const { calls, fetchFn } = ghcr();
    assert.deepEqual(await readRemoteImage(ref, creds, fetchFn), { revision: REV, version: "0.1.9", created: "2026-12-28T10:00:00Z", digest: sha("a") });
    const token = calls.find((c) => c.url.includes("/token"))!;
    assert.equal(new URL(token.url).searchParams.get("scope"), "repository:mimoxh/oa-suite:pull");
    assert.ok(calls.every((c) => c.redirect === "manual"), "跳转必须由代码逐个检查");
  });

  it("PAT 只发给 token 接口，Bearer 不带到 CDN", async () => {
    const { calls, fetchFn } = ghcr();
    await readRemoteImage(ref, creds, fetchFn);
    assert.deepEqual([...new Set(calls.filter((c) => c.auth?.startsWith("Basic")).map((c) => new URL(c.url).pathname))], ["/token"]);
    assert.equal(calls.find((c) => c.url.includes("githubusercontent"))!.auth, null);
  });

  it("质询里的 realm 指向别的主机时，凭据仍只发给配置的仓库", async () => {
    const { calls, fetchFn } = ghcr({ realm: "http://169.254.169.254/token" });
    await readRemoteImage(ref, creds, fetchFn);
    assert.ok(calls.every((c) => ["ghcr.io", "pkg-containers.githubusercontent.com"].includes(new URL(c.url).host)));
  });

  it("blob 跳转到白名单以外的地址时拒绝，不发请求", async () => {
    for (const blobLocation of ["http://169.254.169.254/latest", "https://evil.example.com/x", "http://pkg-containers.githubusercontent.com/x", "https://githubusercontent.com.evil.test/x"]) {
      const { calls, fetchFn } = ghcr({ blobLocation });
      await assert.rejects(readRemoteImage(ref, creds, fetchFn), (e: RegistryError) => e.code === "invalid");
      assert.ok(calls.every((c) => new URL(c.url).host === "ghcr.io"), blobLocation);
    }
  });

  it("没有 revision 标签时仍给出 amd64 manifest 的 digest", async () => {
    const { fetchFn } = ghcr({ labels: null });
    assert.deepEqual(await readRemoteImage(ref, creds, fetchFn), { revision: null, version: null, created: null, digest: sha("a") });
  });

  it("index 里没有 linux/amd64 时报错", async () => {
    const { fetchFn } = ghcr({ index: { mediaType: INDEX, manifests: [{ digest: sha("b"), platform: { os: "linux", architecture: "arm64" } }] } });
    await assert.rejects(readRemoteImage(ref, creds, fetchFn), (e: RegistryError) => e.code === "invalid");
  });

  it("令牌无效、断网都归为固定错误码；错误里没有令牌和响应正文", async () => {
    const denied = ghcr();
    const offline = (async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${PAT}`), { code: "ECONNREFUSED" }) });
    }) as unknown as typeof fetch;
    for (const [fetchFn, token, code] of [
      [denied.fetchFn, "wrong-pat-value", "unauthorized"],
      [offline, PAT, "unreachable"],
    ] as const) {
      await assert.rejects(readRemoteImage(ref, { username: "mimoxh", token }, fetchFn), (e: RegistryError) => {
        assert.ok(e instanceof RegistryError);
        assert.equal(e.code, code);
        const dump = `${e.message} ${e.stack} ${JSON.stringify(e)} ${String(e.cause)}`;
        assert.ok(!dump.includes(token) && !dump.includes("secret-401-body") && !dump.includes("Basic "), dump);
        return true;
      });
    }
  });
});
