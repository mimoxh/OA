import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
  closeGlobalContextMenu,
  extractContextMenuContext,
  openGlobalContextMenu,
  shouldBypassContextMenu,
} from "@/components/ui/context-menu";

type MockNode = {
  tag?: string;
  attrs?: Record<string, string>;
  classes?: string[];
  textContent?: string;
  isContentEditable?: boolean;
  children?: MockNode[];
  parentElement?: MockNode | null;
  matches: (selector: string) => boolean;
  closest: (selector: string) => MockNode | null;
  querySelector: (selector: string) => MockNode | null;
  getAttribute: (name: string) => string | null;
  contains: (other: unknown) => boolean;
};

function matchesSingle(node: MockNode, part: string): boolean {
  const s = part.trim();
  if (!s) return false;
  if (s.startsWith(".")) return (node.classes ?? []).includes(s.slice(1));
  if (s === "a[href]") return node.tag === "a" && typeof node.attrs?.href === "string";
  const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(s);
  if (attrEq) return node.attrs?.[attrEq[1]] === attrEq[2];
  const attrHas = /^\[([^\]]+)\]$/.exec(s);
  if (attrHas) return node.attrs !== undefined && attrHas[1] in node.attrs;
  return node.tag === s.toLowerCase();
}

function mkNode(opts: {
  tag?: string;
  attrs?: Record<string, string>;
  classes?: string[];
  textContent?: string;
  isContentEditable?: boolean;
  children?: MockNode[];
} = {}): MockNode {
  const node: MockNode = {
    tag: opts.tag?.toLowerCase() ?? "div",
    attrs: opts.attrs ?? {},
    classes: opts.classes ?? [],
    textContent: opts.textContent ?? "",
    isContentEditable: opts.isContentEditable,
    children: opts.children ?? [],
    parentElement: null,
    matches(selector: string) {
      return selector.split(",").some((part) => matchesSingle(node, part));
    },
    closest(selector: string) {
      let cur: MockNode | null | undefined = node;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector: string) {
      const parts = selector.trim().split(/\s+/);
      const walk = (root: MockNode, idx: number): MockNode | null => {
        for (const child of root.children ?? []) {
          if (child.matches(parts[idx])) {
            if (idx === parts.length - 1) return child;
            const nested = walk(child, idx + 1);
            if (nested) return nested;
          }
          const deeper = walk(child, idx);
          if (deeper) return deeper;
        }
        return null;
      };
      return walk(node, 0);
    },
    getAttribute(name: string) {
      return node.attrs && name in node.attrs ? node.attrs[name] : null;
    },
    contains(other: unknown) {
      if (other === node) return true;
      for (const child of node.children ?? []) {
        if (child.contains(other)) return true;
      }
      return false;
    },
  };
  for (const child of node.children ?? []) {
    child.parentElement = node;
  }
  return node;
}

const origWindow = (globalThis as { window?: unknown }).window;

function stubWindow(opts: { selection?: string; anchorNode?: unknown; mobileTouch?: boolean }) {
  (globalThis as { window?: unknown }).window = {
    innerWidth: opts.mobileTouch ? 390 : 1440,
    innerHeight: opts.mobileTouch ? 844 : 900,
    matchMedia: (q: string) => ({
      matches: Boolean(opts.mobileTouch && q.includes("pointer: coarse")),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }),
    getSelection: () =>
      opts.selection
        ? {
            isCollapsed: false,
            toString: () => opts.selection!,
            anchorNode: opts.anchorNode ?? null,
            focusNode: opts.anchorNode ?? null,
            rangeCount: 0,
          }
        : {
            isCollapsed: true,
            toString: () => "",
            anchorNode: null,
            focusNode: null,
            rangeCount: 0,
          },
  };
}

afterEach(() => {
  closeGlobalContextMenu();
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = origWindow;
  }
});

describe("ContextMenu：shouldBypassContextMenu 放行与逃生门判定", () => {
  it("Shift+右键、disabled、触屏长按与手机触控模式无条件放行", () => {
    stubWindow({});
    const target = mkNode({ tag: "div" }) as unknown as EventTarget;

    assert.equal(shouldBypassContextMenu({ target, shiftKey: true }), true, "Shift+右键逃生门");
    assert.equal(shouldBypassContextMenu({ target }, { disabled: true }), true, "disabled 放行");
    assert.equal(
      shouldBypassContextMenu({ target, nativeEvent: { pointerType: "touch" } as unknown as Event }),
      true,
      "touch pointerType 放行",
    );

    stubWindow({ mobileTouch: true });
    assert.equal(shouldBypassContextMenu({ target }), true, "窄屏触控设备放行，交由 ActionSheet");
  });

  it("输入框、textarea、select、contenteditable 与 .ProseMirror 默认放行；allowInsideEditable 可显式覆盖", () => {
    stubWindow({});
    const input = mkNode({ tag: "input" }) as unknown as EventTarget;
    const textarea = mkNode({ tag: "textarea" }) as unknown as EventTarget;
    const select = mkNode({ tag: "select" }) as unknown as EventTarget;
    const editableInner = mkNode({ tag: "span" });
    mkNode({ tag: "div", attrs: { contenteditable: "true" }, children: [editableInner] });
    const pmInner = mkNode({ tag: "p" });
    mkNode({ tag: "div", classes: ["ProseMirror"], children: [pmInner] });

    for (const target of [input, textarea, select, editableInner as unknown as EventTarget, pmInner as unknown as EventTarget]) {
      assert.equal(shouldBypassContextMenu({ target }), true);
      assert.equal(shouldBypassContextMenu({ target }, { allowInsideEditable: true }), false);
    }

    const plain = mkNode({ tag: "span" }) as unknown as EventTarget;
    assert.equal(shouldBypassContextMenu({ target: plain }), false);
  });

  it("选区策略：native（默认）放行，include-copy 与 ignore 允许打开自定义菜单；选区不在当前容器内时不放行", () => {
    const insideText = mkNode({ tag: "span", textContent: "选中的文本" });
    const container = mkNode({ tag: "div", children: [insideText] });
    const outsideNode = mkNode({ tag: "span", textContent: "容器外文本" });

    stubWindow({ selection: "选中的文本", anchorNode: insideText });
    const evInside = {
      target: insideText as unknown as EventTarget,
      currentTarget: container as unknown as EventTarget,
    };

    assert.equal(shouldBypassContextMenu(evInside), true, "默认 native 策略放行选区");
    assert.equal(shouldBypassContextMenu(evInside, { selectionPolicy: "native" }), true);
    assert.equal(shouldBypassContextMenu(evInside, { selectionPolicy: "include-copy" }), false, "include-copy 允许自定义菜单");
    assert.equal(shouldBypassContextMenu(evInside, { selectionPolicy: "ignore" }), false, "ignore 允许自定义菜单");

    stubWindow({ selection: "容器外文本", anchorNode: outsideNode });
    assert.equal(shouldBypassContextMenu(evInside, { selectionPolicy: "native" }), false, "选区在容器外时不拦截当前容器右键");
  });
});

describe("ContextMenu：extractContextMenuContext 语义提取与全局状态", () => {
  it("提取选区文本、Markdown 代码块（data-md-code 与 pre>code）和链接地址", () => {
    const codeText = mkNode({ tag: "code", textContent: "const answer = 42;\nconsole.log(answer);" });
    const pre = mkNode({ tag: "pre", children: [codeText] });
    const header = mkNode({ tag: "div", textContent: "typescript 复制" });
    const codeWrapper = mkNode({ tag: "div", attrs: { "data-md-code": "ts" }, children: [header, pre] });
    const linkSpan = mkNode({ tag: "span", textContent: "查看文档" });
    const link = mkNode({ tag: "a", attrs: { href: "/docs/doc-123" }, children: [linkSpan] });
    const bubble = mkNode({ tag: "div", children: [codeWrapper, link] });

    stubWindow({ selection: "answer = 42", anchorNode: codeText });
    const ctxOnCode = extractContextMenuContext({
      target: codeText as unknown as EventTarget,
      currentTarget: bubble as unknown as EventTarget,
    } as unknown as ReactMouseEvent<HTMLElement>);

    assert.equal(ctxOnCode.selectionText, "answer = 42");
    assert.equal(ctxOnCode.codeBlockText, "const answer = 42;\nconsole.log(answer);");
    assert.equal(ctxOnCode.linkHref, null);

    // 落点在代码块工具栏标题上同样能只提取 <code> 内容而不混入“复制”按钮文案
    const ctxOnCodeHeader = extractContextMenuContext({
      target: header as unknown as EventTarget,
      currentTarget: bubble as unknown as EventTarget,
    } as unknown as ReactMouseEvent<HTMLElement>);
    assert.equal(ctxOnCodeHeader.codeBlockText, "const answer = 42;\nconsole.log(answer);");

    // 落点在链接内部提取 href
    stubWindow({});
    const ctxOnLink = extractContextMenuContext({
      target: linkSpan as unknown as EventTarget,
      currentTarget: bubble as unknown as EventTarget,
    } as unknown as ReactMouseEvent<HTMLElement>);
    assert.equal(ctxOnLink.selectionText, "");
    assert.equal(ctxOnLink.codeBlockText, null);
    assert.equal(ctxOnLink.linkHref, "/docs/doc-123");
  });

  it("openGlobalContextMenu 对空菜单返回 false，对有效菜单返回 true", () => {
    assert.equal(
      openGlobalContextMenu({ x: 100, y: 120, items: [{ key: "h", label: "隐藏", hidden: true }] }),
      false,
    );
    assert.equal(
      openGlobalContextMenu({ x: 100, y: 120, items: [{ key: "ok", label: "复制" }] }),
      true,
    );
    closeGlobalContextMenu();
  });
});
