// OA 五项任务验收套件的共用工具（规格：.scratch/oa-5tasks/spec.md，工单：.scratch/oa-5tasks/issues/）。#NN 是内网 Forgejo 的工单号。
// 工单还没实现的行为是真实断言，标 pending("#NN …")：平时记为 todo，pnpm test 保持绿；实现一张工单时先删掉它的 pending（变红），再让它通过。
// 没有标 pending 的用例现在就通过，实现之后也必须保持通过。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(__dirname, "../..");

/** 还没实现的用例。OA5_RED=1 时按普通用例计数，用来看红灯和失败原因 */
export const pending = (ticket: string) => (process.env.OA5_RED === "1" ? {} : { todo: ticket });

export const exists = (rel: string) => fs.existsSync(path.join(ROOT, rel));
export const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** rel 目录下（递归）的 .ts / .tsx 文件，仓库相对路径，按字母序，不含生成代码 */
export function sourceFiles(rel: string): string[] {
  return fs
    .readdirSync(path.join(ROOT, rel), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
    .map((e) => path.relative(ROOT, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((f) => !f.startsWith("src/generated/"))
    .sort();
}

/** 按名字导入本轮新建的模块（"@/…"）；文件或导出还不存在时按「缺少导出」失败，验收测试先提交也不影响类型检查 */
export async function loadModule<T>(specifier: string, names: readonly (keyof T & string)[]): Promise<T> {
  const file = specifier.replace(/^@\//, "src/");
  const mod = [".ts", ".tsx"].some((ext) => exists(file + ext)) ? ((await import(specifier)) as Record<string, unknown>) : {};
  for (const name of names) assert.notEqual(mod[name], undefined, `${specifier} 应导出 ${name}`);
  return mod as T;
}

// ── renderToStaticMarkup 的输出 → 元素树（输出总是闭合良好，不需要完整的 HTML 解析器） ──

export type El = { tag: string; attrs: Record<string, string>; children: (El | string)[]; parent: El | null };

const VOID = new Set(["area", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'" };
const decode = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#x27);/g, (m) => ENTITIES[m]);

export function parseHtml(html: string): El {
  const root: El = { tag: "#root", attrs: {}, children: [], parent: null };
  let cur = root;
  for (const m of html.matchAll(/<!--[\s\S]*?-->|<\/([\w:-]+)>|<([\w:-]+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
    const [, close, open, attrText = "", selfClosed, text] = m;
    if (close) cur = cur.parent ?? root;
    else if (open) {
      const attrs = Object.fromEntries([...attrText.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)].map((a) => [a[1].toLowerCase(), decode(a[2] ?? "")]));
      const el: El = { tag: open, attrs, children: [], parent: cur };
      cur.children.push(el);
      if (!selfClosed && !VOID.has(open)) cur = el;
    } else if (text) cur.children.push(decode(text));
  }
  return root;
}

/** 子孙元素（文档顺序），可带条件 */
export function all(el: El, match: (e: El) => boolean = () => true): El[] {
  return el.children.flatMap((c) => (typeof c === "string" ? [] : [...(match(c) ? [c] : []), ...all(c, match)]));
}
export const byAttr = (el: El, name: string, value?: string) => all(el, (e) => name in e.attrs && (value === undefined || e.attrs[name] === value));
export const textOf = (el: El): string => el.children.map((c) => (typeof c === "string" ? c : textOf(c))).join("");
export const classesOf = (el: El) => (el.attrs.class ?? "").split(/\s+/).filter(Boolean);

const ancestors = (el: El): El[] => (el.parent ? [el, ...ancestors(el.parent)] : [el]);
/** 按本仓库的断点约定判断一个元素在桌面（>= md）/ 手机上是否显示：md:hidden 只在手机，max-md:hidden 只在桌面，hidden md:flex 只在桌面 */
export const shownOn = (el: El, device: "desktop" | "mobile") =>
  ancestors(el).every((e) => {
    const cls = classesOf(e);
    if (device === "mobile") return !cls.some((c) => c === "hidden" || c === "max-md:hidden");
    if (cls.includes("md:hidden")) return false;
    return !cls.includes("hidden") || cls.some((c) => /^(sm|md|lg|xl):(block|flex|grid|inline|inline-flex|inline-block|contents)$/.test(c));
  });
