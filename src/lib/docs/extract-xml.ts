/**
 * 服务端用的极简 XML 解析（OOXML：docx / pptx 的部件都是规范的 XML）。
 * 只建元素树与文本节点；不展开自定义实体、不处理 DTD，避免实体膨胀攻击。按 localName 查找，忽略命名空间前缀。
 */

export type XmlEl = { name: string; local: string; attrs: Record<string, string>; children: XmlNode[] };
export type XmlNode = XmlEl | string;

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[e] ?? m;
  });
}

const localOf = (name: string) => name.slice(name.indexOf(":") + 1);
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function parseXml(src: string): XmlEl {
  const root: XmlEl = { name: "#root", local: "#root", attrs: {}, children: [] };
  const stack: XmlEl[] = [root];
  TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.children.push(m[1]);
    else if (m[2] !== undefined) {
      // 容错：关闭标签不匹配时回退到最近的同名元素
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === m[2]) {
          stack.length = i;
          break;
        }
      }
    } else if (m[3] !== undefined) {
      const attrs: Record<string, string> = {};
      ATTR.lastIndex = 0;
      let a: RegExpExecArray | null;
      while ((a = ATTR.exec(m[4] ?? ""))) attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? "");
      const el: XmlEl = { name: m[3], local: localOf(m[3]), attrs, children: [] };
      top.children.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6] !== undefined) {
      top.children.push(decodeEntities(m[6]));
    }
  }
  return root;
}

export const isEl = (n: XmlNode | undefined | null): n is XmlEl => !!n && typeof n !== "string";

export function kids(el: XmlEl | null | undefined, local?: string): XmlEl[] {
  if (!el) return [];
  return el.children.filter((c): c is XmlEl => isEl(c) && (!local || c.local === local));
}

export function kid(el: XmlEl | null | undefined, local: string): XmlEl | null {
  if (!el) return null;
  for (const c of el.children) if (isEl(c) && c.local === local) return c;
  return null;
}

export function pathOf(el: XmlEl | null | undefined, ...locals: string[]): XmlEl | null {
  let cur: XmlEl | null | undefined = el;
  for (const l of locals) cur = kid(cur, l);
  return cur ?? null;
}

/** 深度优先找第一个 / 全部指定 localName 的后代 */
export function find(el: XmlEl | null | undefined, local: string): XmlEl | null {
  if (!el) return null;
  for (const c of el.children) {
    if (!isEl(c)) continue;
    if (c.local === local) return c;
    const r = find(c, local);
    if (r) return r;
  }
  return null;
}

export function findAll(el: XmlEl | null | undefined, local: string, out: XmlEl[] = []): XmlEl[] {
  if (!el) return out;
  for (const c of el.children) {
    if (!isEl(c)) continue;
    if (c.local === local) out.push(c);
    else findAll(c, local, out);
  }
  return out;
}

/** 按 localName 读属性（w:val、r:id、val 都能读到） */
export function attr(el: XmlEl | null | undefined, local: string): string | null {
  if (!el) return null;
  if (local in el.attrs) return el.attrs[local];
  for (const [k, v] of Object.entries(el.attrs)) if (localOf(k) === local) return v;
  return null;
}

/** 元素下全部文本（不含标签） */
export function textOf(el: XmlNode | null | undefined): string {
  if (!el) return "";
  if (typeof el === "string") return el;
  return el.children.map(textOf).join("");
}
