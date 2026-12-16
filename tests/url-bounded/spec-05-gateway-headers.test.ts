// URL 解析加上限 #05「生产网关：检查 Origin、Host、X-Forwarded-Host、Referer」（.scratch/url-hardening/issues/05-gateway-headers.md）：
// 转发前检查 Origin、Host、X-Forwarded-Host（不超过 1100 字节）和 Referer（不超过 4096 字节），只允许 0x20 到 0x7e；
// 不合格的普通请求回 400、不转发，不合格的 WebSocket 升级回 400、不连上游；健康检查不经过这项检查。
// 在随机端口启动真实网关，后面接假的上游，用原始字节发请求（头按 latin1 写出）。
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { startGateway } from "../../server/desktop/gateway";

const TODO = "#05 生产网关：检查 Origin、Host、X-Forwarded-Host、Referer";

const ORIGIN_1100 = `http://${"a".repeat(1093)}`;
const ORIGIN_1101 = `http://${"a".repeat(1094)}`;
const REFERER_4096 = `http://r.example/${"a".repeat(4096 - 17)}`;
const REFERER_4097 = `${REFERER_4096}a`;
const HOST_1101 = "a".repeat(1101);
/** 含 latin1 高位字节（é = 0xE9） */
const LATIN1_HOST = `${"é.".repeat(10)}com`;

let nextHits = 0;
let rtConnections = 0;
/** 上游收到的原始连接，结束时全部断开，免得 close 一直等 */
const upstreamSockets = new Set<net.Socket>();
const track = (socket: net.Socket) => {
  upstreamSockets.add(socket);
  socket.on("close", () => upstreamSockets.delete(socket));
};
const nextUpstream = http.createServer((_req, res) => {
  nextHits += 1;
  res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
  res.end("ok");
});
const rtUpstream = net.createServer((socket) => {
  track(socket);
  rtConnections += 1;
  socket.once("data", () => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
});
const collabUpstream = net.createServer((socket) => {
  track(socket);
  socket.end();
});
let gateway: http.Server;
let gatewayPort = 0;

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** 发一个原始请求（头按 latin1 字节写出），读到响应头结束就返回状态码 */
async function rawStatus(lines: readonly string[]): Promise<number> {
  const socket = net.connect(gatewayPort, "127.0.0.1");
  await once(socket, "connect");
  socket.write(Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"));
  let received = "";
  try {
    for await (const chunk of socket) {
      received += Buffer.from(chunk as Uint8Array).toString("latin1");
      if (received.includes("\r\n\r\n")) break;
    }
  } finally {
    socket.destroy();
  }
  const m = /^HTTP\/1\.1 (\d{3})/.exec(received);
  assert.ok(m, `应收到 HTTP 响应，实际：${JSON.stringify(received.slice(0, 120))}`);
  return Number(m[1]);
}

/** 普通 GET；headers 里没给 Host 时用 127.0.0.1 */
function get(path: string, headers: Record<string, string> = {}): string[] {
  const all = { Host: "127.0.0.1", Connection: "close", ...headers };
  return [`GET ${path} HTTP/1.1`, ...Object.entries(all).map(([k, v]) => `${k}: ${v}`)];
}

/** WebSocket 升级到 /rt */
function upgrade(headers: Record<string, string> = {}): string[] {
  const all = { Host: "127.0.0.1", Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13", ...headers };
  return ["GET /rt HTTP/1.1", ...Object.entries(all).map(([k, v]) => `${k}: ${v}`)];
}

/** 断言请求被网关拦下：回 400，上游没有收到 */
async function assertRejected(lines: readonly string[], what: string): Promise<void> {
  const before = nextHits;
  assert.equal(await rawStatus(lines), 400, what);
  assert.equal(nextHits, before, `${what}：上游不应收到请求`);
}

before(async () => {
  const [nextPort, rtPort, collabPort] = await Promise.all([listen(nextUpstream), listen(rtUpstream), listen(collabUpstream)]);
  gateway = await startGateway({ port: 0, host: "127.0.0.1", nextPort, collabPort, rtPort, enableControl: false, healthCheck: async () => ({ ok: true }) });
  gatewayPort = (gateway.address() as AddressInfo).port;
});

after(async () => {
  gateway.closeAllConnections();
  nextUpstream.closeAllConnections();
  for (const socket of upstreamSockets) socket.destroy();
  for (const server of [gateway, nextUpstream, rtUpstream, collabUpstream]) {
    server.close();
    await once(server, "close");
  }
});

describe("#05 正常请求照常转发（今天就成立）", () => {
  it("带端口的 Origin、普通 Referer、多级代理的 X-Forwarded-Host", async () => {
    const before = nextHits;
    const status = await rawStatus(get("/ping", { Origin: "https://oa.example.com:8443", Referer: "https://oa.example.com/messages?id=1", "X-Forwarded-Host": "oa.example.com, proxy.local" }));
    assert.equal(status, 200);
    assert.equal(nextHits, before + 1);
  });

  it("恰好 1100 字节的 Origin 和恰好 4096 字节的 Referer", async () => {
    assert.equal(ORIGIN_1100.length, 1100);
    assert.equal(REFERER_4096.length, 4096);
    assert.equal(await rawStatus(get("/ping", { Origin: ORIGIN_1100, Referer: REFERER_4096 })), 200);
  });

  it("正常的 WebSocket 升级转给实时服务", async () => {
    const before = rtConnections;
    assert.equal(await rawStatus(upgrade({ Origin: "https://oa.example.com" })), 101);
    assert.equal(rtConnections, before + 1);
  });

  it("健康检查不经过这项检查", async () => {
    assert.equal(await rawStatus(get("/health", { Origin: ORIGIN_1101 })), 200);
  });
});

describe("#05 超长的请求头回 400，不转发", () => {
  it("Origin 超过 1100 字节", { todo: TODO }, async () => {
    await assertRejected(get("/ping", { Origin: ORIGIN_1101 }), "Origin 1101 字节");
  });

  it("Host 超过 1100 字节", { todo: TODO }, async () => {
    await assertRejected(get("/ping", { Host: HOST_1101 }), "Host 1101 字节");
  });

  it("X-Forwarded-Host 超过 1100 字节", { todo: TODO }, async () => {
    await assertRejected(get("/ping", { "X-Forwarded-Host": HOST_1101 }), "X-Forwarded-Host 1101 字节");
  });

  it("Referer 超过 4096 字节", { todo: TODO }, async () => {
    await assertRejected(get("/ping", { Referer: REFERER_4097 }), "Referer 4097 字节");
  });
});

describe("#05 含非 ASCII 字节的请求头回 400，不转发", () => {
  for (const [name, value] of [
    ["Origin", `http://${LATIN1_HOST}`],
    ["Host", LATIN1_HOST],
    ["X-Forwarded-Host", LATIN1_HOST],
    ["Referer", `http://${LATIN1_HOST}/a`],
  ] as const) {
    it(name, { todo: TODO }, async () => {
      await assertRejected(get("/ping", { [name]: value }), `${name} 含 é`);
    });
  }
});

describe("#05 WebSocket 升级同样检查", () => {
  it("Origin 超过 1100 字节时回 400，上游收不到连接", { todo: TODO }, async () => {
    const before = rtConnections;
    assert.equal(await rawStatus(upgrade({ Origin: ORIGIN_1101 })), 400);
    assert.equal(rtConnections, before, "实时服务不应收到连接");
  });
});
