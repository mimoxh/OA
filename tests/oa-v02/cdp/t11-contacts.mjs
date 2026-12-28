// T11 真实浏览器走查之一：通讯录在各宽度下的排版、个性化背景（预设 / 约 100MB 的真实 PNG / 伪装文件）。运行方式见 .agents/skills/verify-oa/SKILL.md。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { recorder, settle, signIn, visible } from "../../oa-5tasks/cdp/steps.mjs";
import { clickAt, dragPanel, first, noOverflow, noOverlap, pause, rect, rects, viewport } from "./t11-shared.mjs";

/** 不压缩的渐变 PNG：6000×5800 约 100MB，浏览器能正常解码 */
function bigPng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1) + 1;
    for (let x = 0; x < width; x += 1) {
      const wave = 40 * Math.sin(x / 260 + y / 410) + 30 * Math.cos(y / 170);
      raw[row + x * 3] = 60 + wave + (120 * y) / height;
      raw[row + x * 3 + 1] = 90 + wave + (60 * x) / width;
      raw[row + x * 3 + 2] = 150 - wave * 0.5;
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
}

async function pickFile(page, file) {
  const { root } = await page.send("DOM.getDocument", {});
  const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "[data-profile-bg-file]" });
  assert.ok(nodeId, "对话框里应有文件选择");
  await page.send("DOM.setFileInputFiles", { nodeId, files: [file] });
}

export default async function journey(ctx) {
  const { page, sql, fact, evidenceDir } = ctx;
  const { step, finish } = recorder(ctx);
  const [dev] = sql(`SELECT id, name FROM "User" WHERE email = 'dev@demo.com'`);
  const [pm] = sql(`SELECT id FROM "User" WHERE email = 'pm@demo.com'`);
  const detailUrl = `/contacts?member=${dev.id}`;
  const stored = () => sql(`SELECT profileBgType t, profileBgValue v, profileBgMime m FROM "User" WHERE id = ?`, [dev.id])[0];

  /** 逐个宽度看资料面板；1024 / 1280 先把列表拖到最宽，看最挤的情况 */
  const checkDetail = async (label, width, kind) => {
    await viewport(page, width);
    await page.goto(detailUrl);
    assert.ok(await settle(page, `!!${first(`[data-contact-detail="${dev.id}"]`)}`), "资料面板应打开");
    if (width === 1024 || width === 1280) await dragPanel(page, 400);
    if (kind === "image") assert.ok(await settle(page, `(() => { const i = document.querySelector("[data-profile-bg=image] img"); return i?.complete && i.naturalWidth > 0; })()`, 15000), "背景图应加载完");
    await page.shot(`${label}-${width}`);
    await noOverflow(page, `${label} ${width}`);

    const buttons = await rects(page, "[data-contact-detail] [data-contact-action]");
    assert.equal(buttons.length, 4, "四个操作按钮都在");
    for (const b of buttons) assert.ok(b.h <= 40 && b.w >= 44, `${width}「${b.text}」被压缩或折行：${Math.round(b.w)}×${Math.round(b.h)}`);
    const name = await rects(page, "[data-contact-detail-name]");
    assert.ok(name[0].w >= 48 && name[0].h <= 44, `${width} 姓名折成多行：${Math.round(name[0].w)}×${Math.round(name[0].h)}`);
    noOverlap([...name, ...buttons], `${label} ${width}`);
    noOverlap(await rects(page, "[data-contact-fields] > div"), `${label} ${width} 资料`);
    const clipped = await page.eval(`${visible("[data-contact-fields] dd")}.filter((e) => e.scrollWidth > e.clientWidth + 1).length`);
    assert.equal(clipped, 0, `${width} 有资料超出自己的格子`);

    const pane = await rect(page, first("[data-contact-scroll]"));
    const body = await rect(page, first("[data-contact-body]"));
    assert.ok(body.w <= 761, `${width} 内容宽 ${body.w}`);
    const scrollbar = await page.eval(`(() => { const e = ${first("[data-contact-scroll]")}; return e.offsetWidth - e.clientWidth; })()`);
    assert.ok(Math.abs(body.x - pane.x - (pane.right - scrollbar - body.right)) <= 2, `${width} 内容没有居中`);
    const bg = await rect(page, first("[data-profile-bg]"));
    if (kind) {
      assert.ok(bg && Math.abs(bg.w - pane.w) <= 1 && Math.abs(bg.h - pane.h) <= 1, `${width} 背景没有铺满面板`);
      assert.match(await page.eval(`getComputedStyle(document.querySelector("[data-profile-card=glass]")).backdropFilter`), /blur/, "信息应在毛玻璃卡片里");
    } else assert.equal(bg, null, "没设置背景时是白底");
  };
  const WIDTHS = [1024, 1280, 1440, 1920, 2560, 390, 360];
  const sweep = async (label, kind) => {
    for (const w of WIDTHS) await step(`${label} ${w}：按钮、姓名、资料不重叠不折行，内容居中，无横向溢出`, () => checkDetail(label, w, kind));
  };

  // ── 默认白底与列表 ──
  await viewport(page, 1440);
  await signIn(ctx, "pm@demo.com");
  await sweep("contact-default", null);

  for (const w of [390, 360]) {
    await step(`${w} 列表：占满整屏，字母条贴右缘且不占宽度`, async () => {
      await viewport(page, w);
      await page.goto("/contacts");
      assert.ok(await settle(page, `${visible("[data-contact-id]")}.length > 3`), "应有成员列表");
      await page.shot(`contact-list-${w}`);
      const strip = await rect(page, first("[data-letter-index]"));
      assert.ok(strip && Math.abs(strip.right - w) <= 1, `字母条右缘 ${strip?.right}`);
      const row = await rect(page, first("[data-contact-id]"));
      assert.ok(row.x <= 1 && row.right >= w - 1, `列表行 ${row.x}–${row.right}，应占满 ${w}`);
      await noOverflow(page, `列表 ${w}`);
    });
  }

  await step("1440 列表：默认按部门分组，可切换按字母", async () => {
    await viewport(page, 1440);
    await page.goto("/contacts");
    await settle(page, `${visible("[data-contact-group]")}.length > 0`);
    const groups = `${visible("[data-contact-group]")}.map((e) => e.dataset.contactGroup)`;
    const byDept = await page.eval(groups);
    assert.ok(byDept.some((g) => g.length > 1) && !byDept.includes("A"), `默认应按部门：${byDept}`);
    await clickAt(page, `(${visible("button, [role=radio], [role=tab]")}.find((e) => e.innerText.trim() === "按字母") ?? null)`, "按字母");
    assert.ok(await settle(page, `${groups}.every((g) => g.length === 1 || !${JSON.stringify(byDept)}.includes(g) || g === "机器人")`, 3000), "应按字母分组");
    await page.shot("contact-list-by-letter-1440");
    await clickAt(page, `(${visible("button, [role=radio], [role=tab]")}.find((e) => e.innerText.trim() === "按部门") ?? null)`, "按部门");
  });

  // ── 本人设置背景 ──
  await signIn(ctx, "dev@demo.com");
  const openDialog = async () => {
    await viewport(page, 1440);
    await page.goto("/contacts");
    await settle(page, `!!${first("[data-profile-bg-open]")}`);
    await clickAt(page, first("[data-profile-bg-open]"), "个性化背景按钮");
    assert.ok(await settle(page, `!!document.querySelector("[data-profile-bg-file]")`), "对话框应打开");
    await pause(page, 300);
  };
  await step("本人选一个深色预设，立即生效并入库", async () => {
    await openDialog();
    await page.shot("background-dialog");
    await clickAt(page, first("[data-profile-bg-preset=midnight]"), "午夜预设");
    assert.ok(await settle(page, `document.querySelector("[data-profile-bg]")?.dataset.profileBg === "preset"`), "背景应换成预设");
    assert.deepEqual({ ...stored() }, { t: "preset", v: "midnight", m: null });
  });

  await signIn(ctx, "pm@demo.com");
  await sweep("contact-preset", "preset");
  await step("同事改不了别人的背景（403），库里不变", async () => {
    const status = await page.eval(`fetch("/api/users/${dev.id}/background", { method: "DELETE" }).then((r) => r.status)`);
    assert.equal(status, 403);
    assert.equal(stored().t, "preset");
    assert.equal(sql(`SELECT profileBgType t FROM "User" WHERE id = ?`, [pm.id])[0].t, null);
  });

  // ── 上传 ──
  await signIn(ctx, "dev@demo.com");
  const big = path.join(evidenceDir, "big-background.png");
  const bytes = bigPng(6000, 5800);
  const sha = createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(big, bytes);
  const fake = path.join(evidenceDir, "disguised.png");
  fs.writeFileSync(fake, `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
  try {
    await step("把 SVG 改名成 .png 上传：被拒绝，原背景不变", async () => {
      await openDialog();
      await pickFile(page, fake);
      assert.ok(await settle(page, `${visible("[data-sonner-toast]")}.some((e) => /PNG|JPG/.test(e.innerText))`), "应提示只支持 PNG / JPG");
      await page.shot("upload-disguised-rejected");
      assert.equal(stored().v, "midnight");
    });
    await step(`上传 ${(bytes.length / 1048576).toFixed(1)}MB 的 PNG：有进度，完整落盘，取回内容逐字节一致，可走 304`, async () => {
      await openDialog();
      const started = Date.now();
      await pickFile(page, big);
      await settle(page, `!!document.querySelector("[role=status] .font-mono")`, 3000);
      await page.shot("upload-progress");
      assert.ok(await settle(page, `document.querySelector("[data-profile-bg]")?.dataset.profileBg === "image"`, 40000), "上传后背景应换成图片");
      fact("upload", { bytes: bytes.length, ms: Date.now() - started });
      const row = stored();
      assert.deepEqual([row.t, row.m], ["image", "image/png"]);
      assert.match(row.v, /^[0-9a-f-]{36}$/, "库里只有文件键");
      const got = await page.eval(`(async () => {
        const url = "/api/users/${dev.id}/background?v=${row.v}";
        const res = await fetch(url, { cache: "no-store" });
        const body = await res.arrayBuffer();
        const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", body))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const again = await fetch(url, { cache: "no-store", headers: { "If-None-Match": res.headers.get("etag") } });
        return { hash, size: body.byteLength, type: res.headers.get("content-type"), cache: res.headers.get("cache-control"), etag: res.headers.get("etag"), again: again.status };
      })()`);
      fact("served", got);
      assert.equal(got.hash, sha, "取回的图片应与上传的一致");
      assert.equal(got.again, 304);
      assert.match(got.cache, /private/);
    });
  } finally {
    fs.rmSync(big, { force: true });
  }

  await signIn(ctx, "pm@demo.com");
  await sweep("contact-image", "image");

  await signIn(ctx, "dev@demo.com");
  await step("恢复默认：回到白底，库里清空", async () => {
    await openDialog();
    await clickAt(page, first("[data-profile-bg-clear]"), "恢复默认");
    assert.ok(await settle(page, `!document.querySelector("[data-profile-bg]")`), "背景应清除");
    assert.deepEqual({ ...stored() }, { t: null, v: null, m: null });
  });
  finish();
}
