/**
 * WebDAV 用的最小 XML 读写。来自手机和外部服务器，按不可信输入处理：
 * 不支持 DTD 和自定义实体（出现即拒绝），限制嵌套深度，一遍扫描、线性时间。
 */
export const DAV = "DAV:";
export const CALDAV = "urn:ietf:params:xml:ns:caldav";
export const CS = "http://calendarserver.org/ns/";
export const APPLE = "http://apple.com/ns/ical/";

const MAX_DEPTH = 32;
const MAX_NODES = 200_000;

export class XmlError extends Error {}

export type XmlNode = { ns: string; name: string; attrs: Record<string, string>; children: XmlNode[]; text: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|\w{1,10});/g, (_, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new XmlError("XML 字符引用不合法");
      return String.fromCodePoint(code);
    }
    if (!ENTITIES[e]) throw new XmlError("XML 含未定义的实体");
    return ENTITIES[e];
  });
}

const NAME_RE = /[^\s/>=]+/y;
const ATTR_RE = /\s*([^\s/>=]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;

export function parseXml(src: string): XmlNode {
  const s = src.replace(/^\ufeff/, "");
  const stack: { node: XmlNode; qname: string; scope: Map<string, string> }[] = [];
  let root: XmlNode | null = null;
  let nodes = 0;
  let i = 0;
  const until = (end: string, from: number) => {
    const at = s.indexOf(end, from);
    if (at < 0) throw new XmlError("XML 格式不正确");
    return at;
  };
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    const chunk = s.slice(i, lt < 0 ? s.length : lt);
    if (stack.length) stack[stack.length - 1].node.text += decode(chunk);
    else if (chunk.trim()) throw new XmlError("XML 格式不正确");
    if (lt < 0) break;
    if (s.startsWith("<?", lt)) i = until("?>", lt) + 2;
    else if (s.startsWith("<!--", lt)) i = until("-->", lt + 4) + 3;
    else if (s.startsWith("<![CDATA[", lt) && stack.length) {
      const end = until("]]>", lt);
      stack[stack.length - 1].node.text += s.slice(lt + 9, end);
      i = end + 3;
    } else if (s[lt + 1] === "!") throw new XmlError("XML 不允许 DTD");
    else if (s[lt + 1] === "/") {
      const end = until(">", lt);
      const top = stack.pop();
      if (!top || top.qname !== s.slice(lt + 2, end).trim()) throw new XmlError("XML 标签不配对");
      if (!stack.length) root = top.node;
      i = end + 1;
    } else {
      if (root || stack.length >= MAX_DEPTH || ++nodes > MAX_NODES) throw new XmlError("XML 结构超出限制");
      NAME_RE.lastIndex = lt + 1;
      const qname = NAME_RE.exec(s)?.[0];
      if (!qname) throw new XmlError("XML 格式不正确");
      i = NAME_RE.lastIndex;
      const parent = stack.at(-1);
      let scope = parent?.scope ?? new Map([["xml", "http://www.w3.org/XML/1998/namespace"]]);
      const attrs: Record<string, string> = {};
      for (;;) {
        ATTR_RE.lastIndex = i;
        const m = ATTR_RE.exec(s);
        if (!m) break;
        i = ATTR_RE.lastIndex;
        const value = decode(m[2] ?? m[3]);
        if (m[1] === "xmlns" || m[1].startsWith("xmlns:")) {
          if (scope === parent?.scope || !parent) scope = new Map(scope);
          scope.set(m[1].slice(6), value);
        } else attrs[m[1]] = value;
      }
      const tail = /\s*(\/?)>/y;
      tail.lastIndex = i;
      const close = tail.exec(s);
      if (!close) throw new XmlError("XML 格式不正确");
      i = tail.lastIndex;
      const colon = qname.indexOf(":");
      const prefix = colon < 0 ? "" : qname.slice(0, colon);
      const ns = scope.get(prefix) ?? "";
      if (prefix && !ns) throw new XmlError("XML 命名空间未定义");
      const node: XmlNode = { ns, name: qname.slice(colon + 1), attrs, children: [], text: "" };
      parent?.node.children.push(node);
      if (!close[1]) stack.push({ node, qname, scope });
      else if (!parent) root = node;
    }
  }
  if (!root || stack.length) throw new XmlError("XML 格式不正确");
  return root;
}

export const is = (n: XmlNode, ns: string, name: string) => n.ns === ns && n.name === name;
export const child = (n: XmlNode | undefined, ns: string, name: string) => n?.children.find((c) => is(c, ns, name));
export const childrenOf = (n: XmlNode, ns: string, name: string) => n.children.filter((c) => is(c, ns, name));

export const escapeXml = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\r/g, "&#13;");

const PREFIX: Record<string, string> = { [DAV]: "D", [CALDAV]: "C", [CS]: "CS", [APPLE]: "A" };

/** 生成元素；content 必须是已经转义或由 el 生成的内容 */
export function el(ns: string, name: string, content = ""): string {
  const p = PREFIX[ns];
  const tag = p ? `${p}:${name}` : `x:${name}`;
  const decl = p ? "" : ` xmlns:x="${escapeXml(ns)}"`;
  return content ? `<${tag}${decl}>${content}</${tag}>` : `<${tag}${decl}/>`;
}

export const xmlDocument = (name: string, content: string) =>
  `<?xml version="1.0" encoding="utf-8"?>\n<D:${name} xmlns:D="${DAV}" xmlns:C="${CALDAV}" xmlns:CS="${CS}" xmlns:A="${APPLE}">${content}</D:${name}>`;
