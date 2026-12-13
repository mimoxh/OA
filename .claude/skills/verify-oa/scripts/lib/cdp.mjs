// Minimal Chrome DevTools Protocol driver for the verify-oa skill.
// Zero dependencies (Node 22+ global WebSocket/fetch), same approach as mobile/tools/cdp.mjs.
// Input goes through CDP Input.* (trusted mouse/keyboard events at the element's centre), so the
// app sees the same events a user produces. Reads (text, counts, values) use Runtime.evaluate.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./proc.mjs";

const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";

export function findBrowser() {
  if (process.env.OA_VERIFY_BROWSER) return process.env.OA_VERIFY_BROWSER;
  const pf = process.env["PROGRAMFILES"] || "C:\\Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const candidates = isWin
    ? [
        path.join(pf, "Google/Chrome/Application/chrome.exe"),
        path.join(local, "Google/Chrome/Application/chrome.exe"),
        path.join(pf86, "Microsoft/Edge/Application/msedge.exe"),
        path.join(pf, "Microsoft/Edge/Application/msedge.exe"),
      ]
    : isMac
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) throw new Error("No Chrome/Edge/Chromium found. Set OA_VERIFY_BROWSER to a Chromium-based browser executable.");
  return hit;
}

/** Start a private headless browser (own profile dir, own CDP port). Returns { pid, exe, close }. */
export async function launchBrowser({ port, profileDir, logFile, headless = true, width = 1440, height = 900 }) {
  const exe = findBrowser();
  fs.mkdirSync(profileDir, { recursive: true });
  const log = fs.openSync(logFile, "a");
  const args = [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-features=Translate,EdgeCollections,msEdgeShopping",
    "--lang=zh-CN",
    `--window-size=${width},${height}`,
    ...(headless ? ["--headless=new"] : []),
    "about:blank",
  ];
  const child = spawn(exe, args, { stdio: ["ignore", log, log], detached: !isWin, windowsHide: true });
  child.unref();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return { pid: child.pid, exe, version: (await r.json()).Browser };
    } catch {}
    await sleep(250);
  }
  throw new Error(`browser did not open CDP port ${port} within 30s (see ${logFile})`);
}

/**
 * Locator syntax (resolved in the page, first visible match wins):
 *   "css=button[type=submit]" or a bare CSS selector
 *   "text=登录"        element whose trimmed innerText equals the text (prefers button/a/[role]/label)
 *   "text~=登录"       innerText contains the text
 *   "aria=发送图片"     [aria-label="…"] or [title="…"]
 *   "label=审批标题"    the input/select/textarea that belongs to the form label with that text
 *   Append " >> nth=2" to pick the 3rd visible match.
 */
const FIND_FN = String.raw`(function(loc){
  let nth = 0; const m = loc.match(/\s>>\s*nth=(\d+)$/); if (m) { nth = Number(m[1]); loc = loc.slice(0, m.index); }
  const vis = (el) => { if (!el || !el.isConnected) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0; };
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  let list = [];
  if (loc.startsWith('text=') || loc.startsWith('text~=')) {
    const exact = loc.startsWith('text='); const want = norm(loc.slice(exact ? 5 : 6));
    const all = [...document.querySelectorAll('body *')].filter(vis).filter((el) => { const t = norm(el.innerText); return exact ? t === want : t.includes(want); });
    // innermost matches only
    list = all.filter((el) => !all.some((o) => o !== el && el.contains(o)));
    const pref = (el) => el.closest('button,a,[role],label,summary,option') ? 0 : 1;
    list.sort((a, b) => pref(a) - pref(b));
    list = list.map((el) => el.closest('button,a,[role=button],[role=option],[role=menuitem],[role=tab]') || el);
  } else if (loc.startsWith('aria=')) {
    const want = loc.slice(5);
    list = [...document.querySelectorAll('[aria-label],[title]')].filter((el) => el.getAttribute('aria-label') === want || el.getAttribute('title') === want);
  } else if (loc.startsWith('label=')) {
    const want = norm(loc.slice(6));
    const labels = [...document.querySelectorAll('label, span')].filter((el) => norm(el.childNodes.length ? [...el.childNodes].filter((n) => n.nodeType === 3 || (n.nodeType === 1 && !n.matches('input,select,textarea,[contenteditable]'))).map((n) => n.textContent).join('') : el.textContent).replace(/\*$/, '').trim() === want);
    for (const l of labels) {
      const scope = l.tagName === 'LABEL' ? l : l.parentElement;
      const ctl = scope && scope.querySelector('input:not([type=hidden]),select,textarea,[contenteditable=true],button[role=combobox]');
      if (ctl) list.push(ctl);
    }
  } else {
    list = [...document.querySelectorAll(loc.startsWith('css=') ? loc.slice(4) : loc)];
  }
  list = [...new Set(list)].filter(vis);
  return list[nth] || null;
})`;

const KEYS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
};

export class Page {
  constructor({ ws, baseUrl, evidenceDir, defaultTimeout = 60_000 }) {
    this.ws = ws;
    this.baseUrl = baseUrl;
    this.dir = evidenceDir;
    this.timeout = defaultTimeout;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.inflight = new Map();
    this.shotN = 0;
    this.requests = new Map();
    fs.mkdirSync(path.join(this.dir, "screens"), { recursive: true });
    this.stepsFile = path.join(this.dir, "steps.jsonl");
    this.consoleFile = path.join(this.dir, "console.jsonl");
    this.networkFile = path.join(this.dir, "network.jsonl");
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.#onEvent(msg);
        for (const l of this.listeners) l(msg);
      }
    };
  }

  static async connect({ cdpPort, baseUrl, evidenceDir }) {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    let target = list.find((t) => t.type === "page");
    if (!target) target = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("CDP websocket failed"));
    });
    const page = new Page({ ws, baseUrl, evidenceDir });
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    await page.send("Log.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    return page;
  }

  /** A second user: fresh browser context (own cookies/storage) in the same browser, as a separate Page. */
  static async openIsolated({ cdpPort, baseUrl, evidenceDir }) {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    const bws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      bws.onopen = resolve;
      bws.onerror = () => reject(new Error("CDP browser websocket failed"));
    });
    let n = 0;
    const call = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++n;
        const onMsg = (ev) => {
          const m = JSON.parse(String(ev.data));
          if (m.id !== id) return;
          bws.removeEventListener("message", onMsg);
          if (m.error) reject(new Error(`${method}: ${m.error.message}`));
          else resolve(m.result);
        };
        bws.addEventListener("message", onMsg);
        bws.send(JSON.stringify({ id, method, params }));
      });
    const { browserContextId } = await call("Target.createBrowserContext", { disposeOnDetach: false });
    const { targetId } = await call("Target.createTarget", { url: "about:blank", browserContextId });
    bws.close();
    const ws = new WebSocket(`ws://127.0.0.1:${cdpPort}/devtools/page/${targetId}`);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("CDP page websocket failed"));
    });
    const page = new Page({ ws, baseUrl, evidenceDir });
    page.secondary = true;
    for (const d of ["Page.enable", "Runtime.enable", "Network.enable", "Log.enable"]) await page.send(d);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    return page;
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const n = ++this.id;
      this.pending.set(n, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id: n, method, params }));
    });
  }

  #append(file, obj) {
    fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");
  }

  #onEvent(msg) {
    const p = msg.params || {};
    switch (msg.method) {
      case "Runtime.consoleAPICalled":
        if (p.type === "error" || p.type === "warning" || p.type === "warn")
          this.#append(this.consoleFile, { kind: `console.${p.type}`, text: (p.args || []).map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 2000) });
        break;
      case "Runtime.exceptionThrown":
        this.#append(this.consoleFile, { kind: "exception", text: (p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "").slice(0, 4000) });
        break;
      case "Log.entryAdded":
        if (p.entry?.level === "error") this.#append(this.consoleFile, { kind: "log.error", text: p.entry.text, url: p.entry.url });
        break;
      case "Network.requestWillBeSent":
        if (p.type !== "WebSocket" && p.type !== "EventSource") this.inflight.set(p.requestId, Date.now());
        this.requests.set(p.requestId, { method: p.request.method, url: p.request.url, action: p.request.headers?.["Next-Action"] ? true : undefined });
        break;
      case "Network.responseReceived": {
        const req = this.requests.get(p.requestId);
        if (req && (req.method !== "GET" || p.response.status >= 400))
          this.#append(this.networkFile, { method: req.method, url: req.url, status: p.response.status, serverAction: req.action });
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        this.inflight.delete(p.requestId);
        if (msg.method === "Network.loadingFailed" && !p.canceled) {
          const req = this.requests.get(p.requestId);
          this.#append(this.networkFile, { method: req?.method, url: req?.url, failed: p.errorText });
        }
        this.requests.delete(p.requestId);
        break;
    }
  }

  step(action, detail = {}) {
    this.#append(this.stepsFile, { action, ...detail });
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  url() {
    return this.eval("location.href");
  }

  async waitForIdle(quietMs = 500, timeout = this.timeout) {
    const deadline = Date.now() + timeout;
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      // drop requests that never finish (long-poll / streaming) after 15s
      for (const [id, t0] of this.inflight) if (Date.now() - t0 > 15_000) this.inflight.delete(id);
      if (this.inflight.size > 0) quietSince = Date.now();
      else if (Date.now() - quietSince >= quietMs) return;
      await sleep(100);
    }
  }

  async goto(pathOrUrl, { timeout = this.timeout } = {}) {
    const url = /^https?:/.test(pathOrUrl) ? pathOrUrl : this.baseUrl + pathOrUrl;
    const loaded = new Promise((resolve) => {
      const l = (m) => {
        if (m.method === "Page.loadEventFired") {
          this.listeners.delete(l);
          resolve();
        }
      };
      this.listeners.add(l);
    });
    const r = await this.send("Page.navigate", { url });
    if (r.errorText) throw new Error(`navigate ${url}: ${r.errorText}`);
    await Promise.race([loaded, sleep(timeout).then(() => Promise.reject(new Error(`load timeout ${url}`)))]);
    await this.waitForIdle(500, timeout);
    this.step("goto", { url, landed: await this.url() });
  }

  /** Wait until the locator resolves to a visible element; returns its centre point (after scrolling it into view). */
  async locate(loc, { timeout = this.timeout, hittable = true } = {}) {
    const deadline = Date.now() + timeout;
    let last = "not found";
    while (Date.now() < deadline) {
      const r = await this.eval(`(() => {
        const el = ${FIND_FN}(${JSON.stringify(loc)});
        if (!el) return { ok: false, why: 'not found' };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const b = el.getBoundingClientRect();
        const x = b.left + b.width / 2, y = b.top + b.height / 2;
        const top = document.elementFromPoint(x, y);
        const hit = !!top && (top === el || el.contains(top) || top.contains(el));
        return { ok: true, x, y, hit, tag: el.tagName, text: (el.innerText || el.value || '').slice(0, 80) };
      })()`);
      if (r.ok && (!hittable || r.hit)) return r;
      last = r.ok ? "covered by another element" : r.why;
      await sleep(200);
    }
    throw new Error(`locate "${loc}": ${last} after ${timeout}ms`);
  }

  async exists(loc) {
    return this.eval(`!!${FIND_FN}(${JSON.stringify(loc)})`);
  }

  async waitFor(loc, { timeout = this.timeout, state = "visible" } = {}) {
    if (state === "visible") {
      await this.locate(loc, { timeout, hittable: false });
      this.step("waitFor", { loc });
      return;
    }
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (!(await this.exists(loc))) return this.step("waitForHidden", { loc });
      await sleep(200);
    }
    throw new Error(`waitFor hidden "${loc}" timed out`);
  }

  async waitForText(text, { timeout = this.timeout } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await this.eval(`document.body && document.body.innerText.includes(${JSON.stringify(text)})`)) return this.step("waitForText", { text });
      await sleep(200);
    }
    throw new Error(`text "${text}" not on page after ${timeout}ms`);
  }

  async waitForUrl(re, { timeout = this.timeout } = {}) {
    const deadline = Date.now() + timeout;
    let u = "";
    while (Date.now() < deadline) {
      u = await this.url();
      if (re.test(u)) {
        await this.waitForIdle();
        return this.step("waitForUrl", { url: u });
      }
      await sleep(200);
    }
    throw new Error(`url never matched ${re} (last ${u})`);
  }

  async #mouseClick(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }

  async click(loc, opts = {}) {
    const r = await this.locate(loc, opts);
    await this.#mouseClick(r.x, r.y);
    this.step("click", { loc, tag: r.tag, text: r.text });
    await sleep(80);
  }

  async press(key, { modifiers = 0 } = {}) {
    const k = KEYS[key] ?? { key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), text: key };
    await this.send("Input.dispatchKeyEvent", { type: k.text && !modifiers ? "keyDown" : "rawKeyDown", modifiers, ...k, ...(modifiers ? { text: undefined } : {}) });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers, ...k });
    this.step("press", { key, modifiers });
  }

  /** Types into the focused element like an IME commit (fires beforeinput/input). */
  async type(text) {
    await this.send("Input.insertText", { text });
    this.step("type", { text });
  }

  async selectAll() {
    const mod = isMac ? 4 : 2; // Meta on macOS, Ctrl elsewhere
    await this.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: mod, key: "a", code: "KeyA", windowsVirtualKeyCode: 65, commands: ["selectAll"] });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: mod, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
  }

  /** Click the field, replace its content with text, then check the value took. */
  async fill(loc, text) {
    await this.click(loc);
    await this.selectAll();
    await this.press("Backspace");
    if (text) await this.type(text);
    const v = await this.eval(`(() => { const el = ${FIND_FN}(${JSON.stringify(loc)}); return el ? (el.value ?? el.innerText) : null; })()`);
    if (v !== null && v.trim() !== text.trim()) throw new Error(`fill "${loc}": value is ${JSON.stringify(v)}, expected ${JSON.stringify(text)}`);
    this.step("fill", { loc, text });
  }

  /** Native <select>: focus it and step with arrow keys until the wanted option is selected (keyboard path, fires change). */
  async selectOption(loc, optionText) {
    await this.locate(loc, { hittable: false });
    await this.eval(`${FIND_FN}(${JSON.stringify(loc)}).focus()`);
    const target = await this.eval(`(() => { const s = ${FIND_FN}(${JSON.stringify(loc)}); return [...s.options].findIndex((o) => o.text.trim() === ${JSON.stringify(optionText)}); })()`);
    if (target < 0) throw new Error(`select "${loc}" has no option "${optionText}"`);
    for (let i = 0; i < 50; i++) {
      const cur = await this.eval(`${FIND_FN}(${JSON.stringify(loc)}).selectedIndex`);
      if (cur === target) break;
      await this.press(cur < target ? "ArrowDown" : "ArrowUp");
    }
    const final = await this.eval(`(() => { const s = ${FIND_FN}(${JSON.stringify(loc)}); return s.options[s.selectedIndex]?.text.trim(); })()`);
    if (final !== optionText) throw new Error(`select "${loc}": ended on "${final}", wanted "${optionText}"`);
    this.step("selectOption", { loc, optionText });
  }

  /** Visible text of the first match (read-only). */
  async text(loc) {
    return this.eval(`(() => { const el = ${FIND_FN}(${JSON.stringify(loc)}); return el ? el.innerText : null; })()`);
  }

  async count(css) {
    return this.eval(`document.querySelectorAll(${JSON.stringify(css)}).length`);
  }

  async shot(name) {
    const n = String(++this.shotN).padStart(2, "0");
    const file = path.join(this.dir, "screens", `${n}-${name}.png`);
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    this.step("screenshot", { file: path.relative(this.dir, file), url: await this.url() });
    return file;
  }

  async cookies() {
    return (await this.send("Network.getCookies", { urls: [this.baseUrl] })).cookies;
  }

  async close() {
    if (!this.secondary) {
      try {
        await this.send("Browser.close");
      } catch {}
    }
    try {
      this.ws.close();
    } catch {}
  }
}
