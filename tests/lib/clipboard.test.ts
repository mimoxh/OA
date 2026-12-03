/* eslint-disable @typescript-eslint/no-explicit-any -- clipboard 降级路径靠手工 DOM fake */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { copyText, copyWithToast } from "@/lib/clipboard";

/** 最小 DOM fake：只实现 clipboard.ts 降级复制用到的面 */
type FakeEl = {
  role: string | null;
  parent: FakeEl | null;
  appendedTo: FakeEl | null;
  children: FakeEl[];
  value: string;
  style: Record<string, string>;
  attrs: Record<string, string>;
  setAttribute(k: string, v: string): void;
  appendChild(c: FakeEl): FakeEl;
  remove(): void;
  closest(sel?: string): FakeEl | null;
  focus(): void;
  select(): void;
  setSelectionRange(a: number, b: number): void;
};

const doc = {
  body: null as FakeEl | null,
  activeElement: null as FakeEl | null,
  created: [] as FakeEl[],
  copyListeners: [] as ((e: any) => void)[],
  execCalls: 0,
  execActive: null as FakeEl | null,
  execResult: true,
  throwOnExec: false,
  fireCopyEvent: true,
  clipboardWrites: [] as string[],
  clipboardData: null as null | { setData(t: string, v: string): void },
  createElement() {
    const el = makeEl();
    this.created.push(el);
    return el;
  },
  addEventListener(_type: string, h: (e: any) => void) {
    this.copyListeners.push(h);
  },
  removeEventListener(_type: string, h: (e: any) => void) {
    this.copyListeners = this.copyListeners.filter((x) => x !== h);
  },
  execCommand() {
    this.execCalls++;
    this.execActive = this.activeElement;
    if (this.throwOnExec) throw new Error("denied");
    if (this.execResult && this.fireCopyEvent) {
      const ev = { clipboardData: this.clipboardData, preventDefault() {} };
      for (const h of [...this.copyListeners]) h(ev);
    }
    return this.execResult;
  },
};

function makeEl(role: string | null = null): FakeEl {
  const el: FakeEl = {
    role,
    parent: null,
    appendedTo: null,
    children: [],
    value: "",
    style: {},
    attrs: {},
    setAttribute(k, v) {
      el.attrs[k] = v;
    },
    appendChild(c) {
      c.parent = el;
      c.appendedTo = el;
      el.children.push(c);
      return c;
    },
    remove() {
      const i = el.parent?.children.indexOf(el) ?? -1;
      if (i >= 0) el.parent!.children.splice(i, 1);
      el.parent = null;
    },
    closest() {
      // fake：selector 只匹配有 role 的层（[role="dialog"] 等）
      let n: FakeEl | null = el;
      while (n) {
        if (n.role) return n;
        n = n.parent;
      }
      return null;
    },
    focus() {
      doc.activeElement = el;
    },
    select() {
      doc.activeElement = el;
    },
    setSelectionRange() {},
  };
  if (role) el.attrs.role = role;
  return el;
}

const win = {
  isSecureContext: false,
  dispatched: [] as CustomEvent[],
  dispatchEvent(e: Event) {
    this.dispatched.push(e as CustomEvent);
    return true;
  },
};

const nav: { clipboard: null | { writeText(t: string): Promise<void> } } = { clipboard: null };

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
function setGlobal(name: string, value: unknown) {
  if (!savedGlobals.has(name)) savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function installDom() {
  doc.body = makeEl();
  doc.activeElement = null;
  doc.created = [];
  doc.copyListeners = [];
  doc.execCalls = 0;
  doc.execResult = true;
  doc.throwOnExec = false;
  doc.fireCopyEvent = true;
  doc.clipboardWrites = [];
  doc.clipboardData = { setData: (t, v) => doc.clipboardWrites.push(`${t}:${v}`) };
  win.isSecureContext = false;
  win.dispatched = [];
  nav.clipboard = null;
  setGlobal("document", doc);
  setGlobal("window", win);
  setGlobal("navigator", nav);
}

afterEach(() => {
  for (const [k, d] of savedGlobals) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete (globalThis as any)[k];
  }
  savedGlobals.clear();
});

describe("execCommand 降级复制（非安全上下文）", () => {
  it("焦点在弹窗里时 textarea 挂进弹窗层（FocusScope 抢不走），copy 事件确认写入", async () => {
    installDom();
    const dialogEl = makeEl("dialog");
    doc.body!.appendChild(dialogEl);
    const btn = makeEl();
    dialogEl.appendChild(btn);
    doc.activeElement = btn;

    const ok = await copyText("hello world");
    assert.equal(ok, true);

    const ta = doc.created.at(-1)!;
    assert.equal(ta.appendedTo, dialogEl, "textarea 应挂进持有焦点的弹窗层，而不是 body");
    assert.equal(ta.parent, null, "用完应被移除");
    assert.equal(doc.execActive, ta, "execCommand 时焦点应在 textarea 上");
    assert.ok(doc.clipboardWrites.includes("text/plain:hello world"));
    assert.equal(doc.activeElement, btn, "复制后焦点还原到弹窗内按钮");
    assert.equal(doc.execCalls, 1);
  });

  it("execCommand 返回 true 但没有派发 copy 事件 → 失败（不假报成功）", async () => {
    installDom();
    doc.fireCopyEvent = false;
    const ok = await copyText("x");
    assert.equal(ok, false);
    assert.deepEqual(doc.clipboardWrites, []);
  });

  it("execCommand 抛错或返回 false → 失败", async () => {
    installDom();
    doc.throwOnExec = true;
    assert.equal(await copyText("x"), false);
    doc.throwOnExec = false;
    doc.execResult = false;
    assert.equal(await copyText("x"), false);
  });
});

describe("navigator.clipboard 路径（安全上下文）", () => {
  it("走 writeText，不碰 execCommand", async () => {
    installDom();
    win.isSecureContext = true;
    let written = "";
    nav.clipboard = {
      writeText: async (t) => {
        written = t;
      },
    };
    assert.equal(await copyText("secure"), true);
    assert.equal(written, "secure");
    assert.equal(doc.execCalls, 0);
  });

  it("writeText 被拒 → 回退 execCommand 路径", async () => {
    installDom();
    win.isSecureContext = true;
    nav.clipboard = {
      writeText: async () => {
        throw new Error("denied");
      },
    };
    assert.equal(await copyText("fallback"), true);
    assert.equal(doc.execCalls, 1);
    assert.ok(doc.clipboardWrites.includes("text/plain:fallback"));
  });
});

describe("copyWithToast 兜底", () => {
  it("彻底失败时派发 oa:copy-fallback 带上原文与标签", async () => {
    installDom();
    doc.fireCopyEvent = false;
    const ok = await copyWithToast("payload-text", "已复制", { label: "配置" });
    assert.equal(ok, false);
    const ev = win.dispatched.find((e) => e.type === "oa:copy-fallback");
    assert.ok(ev, "应派发兜底事件");
    assert.equal((ev as CustomEvent).detail.text, "payload-text");
    assert.equal((ev as CustomEvent).detail.label, "配置");
  });

  it("{ fallback: false } 时不派发兜底事件（组件自带行内兜底）", async () => {
    installDom();
    doc.fireCopyEvent = false;
    const ok = await copyWithToast("payload-text", "已复制", { fallback: false });
    assert.equal(ok, false);
    assert.equal(win.dispatched.filter((e) => e.type === "oa:copy-fallback").length, 0);
  });
});
