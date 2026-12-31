// PRJ001-31 B2：工作流的安全出站请求（地址拦截、连接固定到已校验 IP、证书校验、限额与错误信息脱敏）
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { inspect } from "node:util";
import { validateAiUrl } from "@/lib/ai/url";
import { assertResolvedPublic, isMetadataAddress, isPrivateAddress, validateOutboundUrl } from "@/lib/im/webhook-crypto";
import {
  OUTBOUND_MAX_BODY_BYTES,
  WorkflowOutboundError,
  createWorkflowFetch,
  workflowOutboundRequest,
  workflowSafeFetch,
  type OutboundErrorCode,
  type OutboundOptions,
} from "@/lib/workflow/connect/outbound";
import { TEST_TLS_CERT, TEST_TLS_KEY } from "./fixtures/tls";

const HOST = "api.workflow.test";
const SECRET = "tok-SECRET-1234567890";

const dns = (...ips: string[]) => async () => ips.map((address) => ({ address, family: net.isIP(address) }));
const LOOPBACK = dns("127.0.0.1");
const LOCAL: OutboundOptions = { allowPrivateNetwork: true, resolve: LOOPBACK };

/** 断言以指定错误码失败，且错误的任何可打印形式都不含路径、查询串与凭据 */
async function fails(promise: Promise<unknown>, code: OutboundErrorCode): Promise<WorkflowOutboundError> {
  const error = await promise.then(
    () => assert.fail(`应当以 ${code} 失败`),
    (e: unknown) => e,
  );
  assert.ok(error instanceof WorkflowOutboundError, inspect(error));
  assert.equal(error.code, code, error.message);
  for (const text of [error.message, inspect(error, { depth: 10, showHidden: true }), JSON.stringify(error), error.stack ?? ""]) {
    assert.ok(!text.includes(SECRET) && !text.includes("/private-path") && !text.includes("token="), text);
  }
  return error;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let handler: Handler = (_req, res) => void res.end("ok");
let hits = 0;
let connections = 0;
const onRequest: Handler = (req, res) => {
  hits += 1;
  res.on("error", () => {});
  handler(req, res);
};
const plain = http.createServer(onRequest);
const secure = https.createServer({ cert: TEST_TLS_CERT, key: TEST_TLS_KEY }, onRequest);
let httpBase = "";
let httpsPort = 0;

before(async () => {
  for (const server of [plain, secure]) {
    server.on("connection", () => (connections += 1));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  }
  httpBase = `http://${HOST}:${(plain.address() as AddressInfo).port}`;
  httpsPort = (secure.address() as AddressInfo).port;
});
after(() => {
  for (const server of [plain, secure]) {
    server.closeAllConnections();
    server.close();
  }
});

const serve = (next: Handler) => {
  handler = next;
  hits = 0;
  connections = 0;
};

const target = `/private-path?token=${SECRET}`;

describe("共用的 IP 检查：NAT64 与 6to4", () => {
  const embedded = ["64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b::808:808", "64:ff9b::127.0.0.1", "2002:7f00:1::", "2002:c0a8:101::1", "2002:808:808::1"];
  it("整段按不可信地址处理，邻近的公网 IPv6 不受影响", () => {
    for (const ip of embedded) assert.equal(isPrivateAddress(ip), true, ip);
    for (const ip of ["2606:4700::1111", "2001:4860:4860::8888", "2003::1", "64:ff9a::1"]) assert.equal(isPrivateAddress(ip), false, ip);
  });

  it("内嵌的元数据地址能识别出来", () => {
    for (const ip of ["64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "::ffff:169.254.169.254"]) assert.equal(isMetadataAddress(ip), true, ip);
    assert.equal(isMetadataAddress("64:ff9b::808:808"), false);
  });

  it("Webhook 与 AI 服务地址一起受益", async () => {
    const strict = { allowPrivate: false, allowedHosts: [] };
    assert.throws(() => validateOutboundUrl("http://[64:ff9b::7f00:1]/", strict), /内网/);
    assert.throws(() => validateOutboundUrl("http://[2002:7f00:1::]/", strict), /内网/);
    assert.throws(() => validateOutboundUrl("http://[64:ff9b::a9fe:a9fe]/", { allowPrivate: true }), /云元数据/);
    await assert.rejects(assertResolvedPublic("https://x.example.com/", { ...strict, resolve: dns("2002:a00:1::1") }), /内网地址/);
    for (const host of ["[64:ff9b::a9fe:a9fe]", "[64:ff9b::a9fe:a01]", "[2002:a9fe:a01::]"]) {
      assert.throws(() => validateAiUrl(`http://${host}`, { allowPrivate: true }), /不可放行/, host);
    }
  });
});

describe("地址拦截", () => {
  const always = ["169.254.169.254", "2852039166", "169.254.10.1", "[fe80::1]", "[::ffff:169.254.169.254]", "[64:ff9b::a9fe:a9fe]", "[2002:a9fe:a9fe::]", "[fd00:ec2::254]", "metadata.google.internal", "metadata.goog."];
  const internal = ["127.0.0.1", "2130706433", "0.0.0.0", "10.0.0.1", "192.168.1.1", "[::1]", "[::]", "[::ffff:127.0.0.1]", "[64:ff9b::7f00:1]", "[64:ff9b::808:808]", "[2002:7f00:1::]", "[fd00::1]", "localhost", "nas.local"];

  it("默认拦截内网、环回与各种内嵌 IPv4 写法", async () => {
    for (const host of [...always, ...internal]) await fails(workflowSafeFetch(`http://${host}${target}`), "address_blocked");
  });

  it("放行内网后元数据与链路本地仍拦截", async () => {
    for (const host of always) {
      const e = await fails(workflowSafeFetch(`http://${host}${target}`, {}, { allowPrivateNetwork: true }), "address_blocked");
      assert.match(e.message, /不可放行/);
    }
  });

  it("域名解析结果逐个校验：混入一个内网地址也拦截，元数据地址不受放行影响", async () => {
    serve((_req, res) => void res.end("不应到达"));
    for (const ip of ["127.0.0.1", "::1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "169.254.169.254"]) {
      await fails(workflowSafeFetch(httpBase + target, {}, { resolve: dns("93.184.216.34", ip) }), "address_blocked");
    }
    for (const ip of ["169.254.169.254", "169.254.1.1", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::", "fe80::1"]) {
      await fails(workflowSafeFetch(httpBase + target, {}, { allowPrivateNetwork: true, resolve: dns("127.0.0.1", ip) }), "address_blocked");
    }
    assert.equal(connections, 0);
  });

  it("环境变量里的 Webhook 放行不影响工作流", async () => {
    const env = process.env as Record<string, string | undefined>;
    env.WEBHOOK_ALLOW_PRIVATE_NETWORK = "true";
    env.WEBHOOK_ALLOWED_HOSTS = HOST;
    try {
      await fails(workflowSafeFetch(httpBase, {}, { resolve: LOOPBACK }), "address_blocked");
    } finally {
      delete env.WEBHOOK_ALLOW_PRIVATE_NETWORK;
      delete env.WEBHOOK_ALLOWED_HOSTS;
    }
  });

  it("DNS 重绑定：只解析一次，连接固定到校验过的地址，每次请求重新解析并校验", async () => {
    serve((_req, res) => void res.end("ok"));
    let calls = 0;
    const rebind = async () => [{ address: (calls += 1) === 1 ? "127.0.0.1" : "169.254.169.254", family: 4 }];
    const options = { allowPrivateNetwork: true, resolve: rebind };
    assert.equal(await (await workflowSafeFetch(httpBase, {}, options)).text(), "ok");
    assert.equal(calls, 1);
    await fails(workflowSafeFetch(httpBase + target, {}, options), "address_blocked");
    assert.equal(calls, 2);
    assert.equal(hits, 1);
  });

  it("协议、账号密码、格式与解析失败", async () => {
    for (const url of ["ftp://x.example.com/private-path", "file:///private-path", "not a url", `https://u:${SECRET}@x.example.com/`]) await fails(workflowSafeFetch(url), "invalid_url");
    const enotfound = async () => {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${SECRET}`), { code: "ENOTFOUND" });
    };
    await fails(workflowSafeFetch(httpBase + target, {}, { resolve: enotfound }), "dns_failed");
    await fails(workflowSafeFetch(httpBase + target, {}, { resolve: dns() }), "dns_failed");
  });
});

describe("重定向", () => {
  it("3xx 一律报错，不访问 Location", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      serve((_req, res) => void res.writeHead(status, { location: `http://169.254.169.254${target}` }).end());
      await fails(workflowSafeFetch(httpBase, { redirect: "follow" }, LOCAL), "redirect_blocked");
      assert.equal(hits, 1);
    }
  });
});

describe("TLS", () => {
  const url = (host: string) => `https://${host}:${httpsPort}${target}`;
  const ca = TEST_TLS_CERT;

  it("SNI 与 Host 都是原主机名，证书匹配时放行", async () => {
    let seen: unknown;
    serve((req, res) => {
      seen = { sni: (req.socket as import("node:tls").TLSSocket).servername, host: req.headers.host };
      res.end("ok");
    });
    assert.equal(await (await workflowSafeFetch(url(HOST), {}, { ...LOCAL, ca })).text(), "ok");
    assert.deepEqual(seen, { sni: HOST, host: `${HOST}:${httpsPort}` });
  });

  it("CN/SAN 不匹配、自签证书都拒绝，NODE_TLS_REJECT_UNAUTHORIZED=0 也不能降级", async () => {
    serve((_req, res) => void res.end("不应到达"));
    await fails(workflowSafeFetch(url("other.workflow.test"), {}, { ...LOCAL, ca }), "tls_failed");
    await fails(workflowSafeFetch(url("127.0.0.1"), {}, { ...LOCAL, ca }), "tls_failed");
    const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      await fails(workflowSafeFetch(url(HOST), {}, LOCAL), "tls_failed");
    } finally {
      if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
    }
    assert.equal(hits, 0);
  });
});

describe("限额与中断", () => {
  it("响应体超过 2 MB 中断：有无 Content-Length 都一样，正好 2 MB 放行", async () => {
    assert.equal(OUTBOUND_MAX_BODY_BYTES, 2 * 1024 * 1024);
    serve((_req, res) => void res.end(Buffer.alloc(OUTBOUND_MAX_BODY_BYTES + 1)));
    await fails(workflowSafeFetch(httpBase + target, {}, LOCAL), "response_too_large");

    let closed: () => void;
    const aborted = new Promise<void>((resolve) => (closed = resolve));
    serve((_req, res) => {
      res.on("close", () => closed());
      const pump = () => {
        while (!res.destroyed && res.write(Buffer.alloc(64 * 1024)));
        if (!res.destroyed) res.once("drain", pump);
      };
      pump();
    });
    await fails(workflowOutboundRequest({ url: httpBase + target }, LOCAL), "response_too_large");
    await aborted;

    serve((_req, res) => void res.end(Buffer.alloc(OUTBOUND_MAX_BODY_BYTES)));
    assert.equal((await workflowOutboundRequest({ url: httpBase }, LOCAL)).body.byteLength, OUTBOUND_MAX_BODY_BYTES);
  });

  it("压缩内容不解压，直接拒绝（避免解压炸弹）", async () => {
    let accept: unknown;
    serve((req, res) => {
      accept = req.headers["accept-encoding"];
      res.writeHead(200, { "content-encoding": "gzip" }).end("x");
    });
    await fails(workflowSafeFetch(httpBase + target, { headers: { "accept-encoding": "gzip" } }, LOCAL), "unsupported_response");
    assert.equal(accept, "identity");
  });

  it("响应头过大时中断", async () => {
    serve((_req, res) => void res.writeHead(200, { "x-big": "a".repeat(20 * 1024) }).end());
    await fails(workflowSafeFetch(httpBase + target, {}, LOCAL), "headers_too_large");
  });

  it("超时覆盖 DNS、等待响应头与读取响应体，且不能调到 30 秒以上", async () => {
    const quick = { ...LOCAL, timeoutMs: 100 };
    await fails(workflowSafeFetch(httpBase + target, {}, { ...quick, resolve: () => new Promise(() => {}) }), "timeout");
    serve(() => {});
    await fails(workflowSafeFetch(httpBase + target, {}, quick), "timeout");
    serve((_req, res) => void res.writeHead(200).write("一半"));
    await fails(workflowOutboundRequest({ url: httpBase + target }, quick), "timeout");
    await assert.rejects(workflowSafeFetch(httpBase, {}, { ...LOCAL, timeoutMs: 30_001 }), /30/);
  });

  it("对端中途断开、拒绝连接都给出错误，进程不崩溃", async () => {
    serve((_req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("半截", () => res.destroy());
    });
    await fails(workflowOutboundRequest({ url: httpBase + target }, LOCAL), "connection_failed");
    const idle = net.createServer();
    await new Promise<void>((resolve) => idle.listen(0, "127.0.0.1", resolve));
    const { port } = idle.address() as AddressInfo;
    await new Promise((resolve) => idle.close(resolve));
    await fails(workflowSafeFetch(`http://${HOST}:${port}${target}`, {}, LOCAL), "connection_failed");
  });
});

describe("请求", () => {
  it("过滤受控请求头，其余原样发送", async () => {
    let headers: http.IncomingHttpHeaders = {};
    let body = "";
    serve((req, res) => {
      headers = req.headers;
      req.on("data", (c) => (body += c)).on("end", () => res.end());
    });
    await workflowOutboundRequest(
      {
        url: httpBase,
        method: "POST",
        headers: { Host: "evil.test", Connection: "keep-alive", "Content-Length": "9999", "Transfer-Encoding": "chunked", "Proxy-Authorization": "x", Authorization: `Bearer ${SECRET}`, "X-Trace": "1" },
        body: "你好",
      },
      LOCAL,
    );
    assert.equal(headers.host, new URL(httpBase).host);
    assert.equal(headers.connection, "close");
    assert.equal(headers["content-length"], "6");
    assert.equal(headers["transfer-encoding"], undefined);
    assert.equal(headers["proxy-authorization"], undefined);
    assert.equal(headers.authorization, `Bearer ${SECRET}`);
    assert.equal(headers["x-trace"], "1");
    assert.equal(body, "你好");
  });

  it("不合法的请求头与方法报错时不带出内容", async () => {
    await fails(workflowSafeFetch(httpBase, { headers: { authorization: `${SECRET}\r\nx: 1` } }, LOCAL), "invalid_request");
    await fails(workflowSafeFetch(httpBase, { headers: { authorization: `${SECRET}中文` } }, LOCAL), "invalid_request");
    for (const method of ["CONNECT", "TRACE", "PROPFIND"]) await fails(workflowSafeFetch(httpBase, { method }, LOCAL), "invalid_request");
    await fails(workflowSafeFetch(httpBase, { method: "GET", body: SECRET }, LOCAL), "invalid_request");
  });

  it("每次请求新建连接，不复用", async () => {
    serve((_req, res) => void res.end("ok"));
    for (let i = 0; i < 3; i += 1) await workflowOutboundRequest({ url: httpBase }, LOCAL);
    assert.equal(connections, 3);
  });
});

describe("兼容 fetch（注入 MCP SDK）", () => {
  it("接受 string / URL / Request，返回标准 Response", async () => {
    serve((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c)).on("end", () => {
        res.writeHead(201, { "content-type": "application/json", "mcp-session-id": "s1", "set-cookie": ["a=1", "b=2"] });
        res.end(JSON.stringify({ method: req.method, type: req.headers["content-type"], body: Buffer.concat(chunks).toString() }));
      });
    });
    const safeFetch: typeof fetch = createWorkflowFetch(LOCAL);
    const init = { method: "POST", headers: new Headers({ "content-type": "application/json" }), body: '{"jsonrpc":"2.0"}' };
    for (const input of [httpBase, new URL(httpBase)]) {
      const res = await safeFetch(input, init);
      assert.ok(res instanceof Response);
      assert.equal(res.status, 201);
      assert.equal(res.ok, true);
      assert.equal(res.headers.get("mcp-session-id"), "s1");
      assert.deepEqual(res.headers.getSetCookie(), ["a=1", "b=2"]);
      assert.deepEqual(await res.json(), { method: "POST", type: "application/json", body: '{"jsonrpc":"2.0"}' });
    }
    assert.equal(((await (await safeFetch(new Request(httpBase, init))).json()) as { body: string }).body, '{"jsonrpc":"2.0"}');
  });

  it("202 / 204 / HEAD 没有响应体，4xx / 5xx 正常返回", async () => {
    for (const status of [202, 204, 404, 500]) {
      serve((_req, res) => void res.writeHead(status).end());
      const res = await workflowSafeFetch(httpBase, {}, LOCAL);
      assert.equal(res.status, status);
      assert.equal(await res.text(), "");
    }
    serve((_req, res) => void res.writeHead(200, { "content-length": String(OUTBOUND_MAX_BODY_BYTES * 2) }).end());
    assert.equal((await workflowSafeFetch(httpBase, { method: "HEAD" }, LOCAL)).status, 200);
  });

  it("SSE 边到边读；取消读取与反复中断都会断开连接，进程不崩溃", async () => {
    for (let i = 0; i < 20; i += 1) {
      let closed: () => void;
      const disconnected = new Promise<void>((resolve) => (closed = resolve));
      serve((_req, res) => {
        res.on("close", () => closed());
        res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
      });
      const controller = new AbortController();
      const res = await workflowSafeFetch(httpBase, { signal: controller.signal }, LOCAL);
      const reader = res.body!.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), "data: 1\n\n");
      if (i % 2) await reader.cancel();
      else {
        const pending = reader.read();
        controller.abort();
        await assert.rejects(pending, { name: "AbortError" });
      }
      await disconnected;
    }
  });

  it("调用前与等待中都能用 signal 中断", async () => {
    serve(() => {});
    await assert.rejects(workflowSafeFetch(httpBase, { signal: AbortSignal.abort() }, LOCAL), { name: "AbortError" });
    assert.equal(hits, 0);
    const controller = new AbortController();
    const pending = workflowSafeFetch(httpBase, { signal: controller.signal }, LOCAL);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, { name: "AbortError" });
  });
});
