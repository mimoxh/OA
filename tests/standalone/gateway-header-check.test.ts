// 网关转发前的请求头检查（URL 解析加上限 #05 的内部用例）：重复的头逐个检查、400 的响应体、桌面控制接口与 /collab 升级。
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { startGateway } from "../../server/desktop/gateway";

let upstreamHits = 0;
const upstream = http.createServer((_req, res) => {
  upstreamHits += 1;
  res.writeHead(200, { Connection: "close" });
  res.end("ok");
});
const sockets = new Set<net.Socket>();
const collabUpstream = net.createServer((socket) => {
  sockets.add(socket);
  socket.once("data", () => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
});
let gateway: http.Server;
let port = 0;

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** 发原始请求（latin1），读完整个响应 */
async function raw(lines: readonly string[]): Promise<{ status: number; body: string }> {
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"));
  let received = "";
  for await (const chunk of socket) {
    received += Buffer.from(chunk as Uint8Array).toString("latin1");
    if (/^HTTP\/1\.1 101/.test(received) && received.includes("\r\n\r\n")) break;
  }
  socket.destroy();
  const m = /^HTTP\/1\.1 (\d{3})/.exec(received);
  assert.ok(m, `应收到 HTTP 响应，实际：${JSON.stringify(received.slice(0, 120))}`);
  return { status: Number(m[1]), body: received.slice(received.indexOf("\r\n\r\n") + 4) };
}

before(async () => {
  const [nextPort, collabPort] = await Promise.all([listen(upstream), listen(collabUpstream)]);
  gateway = await startGateway({ port: 0, host: "127.0.0.1", nextPort, collabPort, rtPort: collabPort, caldavPort: nextPort, enableControl: true });
  port = (gateway.address() as AddressInfo).port;
});

after(async () => {
  gateway.closeAllConnections();
  upstream.closeAllConnections();
  for (const socket of sockets) socket.destroy();
  for (const server of [gateway, upstream, collabUpstream]) {
    server.close();
    await once(server, "close");
  }
});

describe("网关的请求头检查", () => {
  it("重复出现的头逐个检查：第二个 Referer 超长同样回 400 JSON，上游收不到", async () => {
    const before = upstreamHits;
    const res = await raw(["GET /ping HTTP/1.1", "Host: 127.0.0.1", "Connection: close", "referer: http://a.example/", `Referer: http://a.example/${"a".repeat(4096)}`]);
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).ok, false);
    assert.equal(upstreamHits, before);
  });

  it("桌面控制接口不经过这项检查；正常的 /collab 升级照常转发", async () => {
    assert.equal((await raw(["GET /__oa/health HTTP/1.1", "Host: 127.0.0.1", "Connection: close", `Origin: http://${"é".repeat(10)}`])).status, 200);
    const upgrade = ["GET /collab/doc HTTP/1.1", "Host: 127.0.0.1", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13"];
    assert.equal((await raw(upgrade)).status, 101);
    assert.equal((await raw([...upgrade, `X-Forwarded-Host: ${"é".repeat(4)}`])).status, 400);
  });
});
