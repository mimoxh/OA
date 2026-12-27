// Bridge 脚本下载路由：ETag / SHA-256 / 版本头与 HEAD 必须和 GET 完全一致，弱校验按 RFC 语义命中。
import "./setup-db";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { GET, HEAD } from "@/app/api/orca/bridge/script/route";
import { BRIDGE_VERSION } from "../../scripts/orca/oa-orca-bridge.mjs";

const SCRIPT_PATH = path.resolve(process.cwd(), "scripts/orca/oa-orca-bridge.mjs");

function request(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://127.0.0.1/api/orca/bridge/script", { headers });
}

async function fileBytes(): Promise<Buffer> {
  return fs.readFile(SCRIPT_PATH);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function setOrcaEnabled(enabled: boolean): Promise<void> {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled }, update: { enabled } });
}

before(async () => {
  await setOrcaEnabled(true);
});

describe("Bridge 脚本下载：插件开关", () => {
  it("插件停用：GET 403 plugin_disabled，HEAD 同状态且空 body", async () => {
    await setOrcaEnabled(false);
    try {
      const get = await GET(request());
      assert.equal(get.status, 403);
      assert.equal((await get.json()).code, "plugin_disabled");
      const head = await HEAD(request());
      assert.equal(head.status, 403);
      assert.equal(await head.text(), "");
    } finally {
      await setOrcaEnabled(true);
    }
  });
});

describe("Bridge 脚本下载：200 契约", () => {
  it("无 If-None-Match：正文等于文件字节，哈希、版本与既有四类响应头齐全", async () => {
    const res = await GET(request());
    assert.equal(res.status, 200);
    const body = Buffer.from(await res.arrayBuffer());
    const disk = await fileBytes();
    assert.ok(body.equals(disk), "响应正文必须逐字节等于磁盘脚本");
    const hex = sha256(body);
    assert.equal(res.headers.get("X-Content-SHA256"), hex);
    assert.equal(res.headers.get("ETag"), `"sha256-${hex}"`);
    assert.equal(res.headers.get("X-Bridge-Version"), BRIDGE_VERSION);
    assert.equal(res.headers.get("Content-Type"), "text/javascript; charset=utf-8");
    assert.equal(res.headers.get("Content-Disposition"), 'inline; filename="oa-orca-bridge.mjs"');
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  });
});

describe("Bridge 脚本下载：If-None-Match", () => {
  it("强 ETag / 弱 ETag / 列表命中 / 星号都返回 304，空 body 且校验头齐全", async () => {
    const disk = await fileBytes();
    const hex = sha256(disk);
    const etag = `"sha256-${hex}"`;
    for (const value of [etag, `W/${etag}`, `"other", W/${etag}`, "*"]) {
      const res = await GET(request({ "If-None-Match": value }));
      assert.equal(res.status, 304, value);
      assert.equal(await res.text(), "", value);
      assert.equal(res.headers.get("ETag"), etag, value);
      assert.equal(res.headers.get("X-Content-SHA256"), hex, value);
      assert.equal(res.headers.get("X-Bridge-Version"), BRIDGE_VERSION, value);
      assert.equal(res.headers.get("Cache-Control"), "no-store", value);
    }
  });

  it("另一个哈希与去掉引号的裸 hex 都不命中，仍返回 200 全量正文", async () => {
    const disk = await fileBytes();
    const hex = sha256(disk);
    for (const value of [`"sha256-${"0".repeat(64)}"`, hex]) {
      const res = await GET(request({ "If-None-Match": value }));
      assert.equal(res.status, 200, value);
      const body = Buffer.from(await res.arrayBuffer());
      assert.ok(body.equals(disk), value);
    }
  });
});

describe("Bridge 脚本下载：HEAD", () => {
  it("HEAD 200：空 body，响应头逐项与 GET 200 相同", async () => {
    const get = await GET(request());
    const head = await HEAD(request());
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.deepEqual([...head.headers.entries()], [...get.headers.entries()]);
  });

  it("HEAD 304：条件命中时状态与响应头逐项对齐 GET 304", async () => {
    const disk = await fileBytes();
    const etag = `"sha256-${sha256(disk)}"`;
    const get = await GET(request({ "If-None-Match": etag }));
    const head = await HEAD(request({ "If-None-Match": etag }));
    assert.equal(get.status, 304);
    assert.equal(head.status, 304);
    assert.equal(await head.text(), "");
    assert.deepEqual([...head.headers.entries()], [...get.headers.entries()]);
  });
});
