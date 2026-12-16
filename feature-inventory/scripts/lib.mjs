// 公共助手：仓库根、文件清单（git ls-files，只看已提交内容）、按 features.json 最长前缀把文件归入功能。
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** 分析对象：默认本盘点所在的仓库；FI_ROOT 可指向其他工作树（原型前后对比），FI_DATA 指定输出目录 */
export const ROOT = process.env.FI_ROOT ? path.resolve(process.env.FI_ROOT) : path.resolve(FI_DIR, "..");
export const DATA_DIR = process.env.FI_DATA ? path.resolve(process.env.FI_DATA) : path.join(FI_DIR, "data");
mkdirSync(DATA_DIR, { recursive: true });

export const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 30 });

export const FEATURES = JSON.parse(readFileSync(path.join(FI_DIR, "features.json"), "utf8")).features;
export const FEATURE_BY_ID = new Map(FEATURES.map((f) => [f.id, f]));

const RULES = FEATURES.flatMap((f) => f.paths.map((p) => [p, f.id])).sort((a, b) => b[0].length - a[0].length);

/** 文件归属的功能 id；tests/ 下为 "tests"，feature-inventory 自身为 "inventory"，其他未归类为 "other" */
export function featureOf(file) {
  if (file.startsWith("feature-inventory/")) return "inventory";
  if (file.startsWith("tests/")) return "tests";
  for (const [prefix, id] of RULES) if (file.startsWith(prefix)) return id;
  return "other";
}

/** 基线中已跟踪的文件（排除本盘点目录） */
export function trackedFiles() {
  return git("ls-files", "-z")
    .split("\0")
    .filter((f) => f && !f.startsWith("feature-inventory/"));
}

export const CODE_RE = /\.(ts|tsx|mts|mjs|js|cjs|rs|css|sql|sh|ps1|kt|java|swift)$/;

export function loc(file) {
  try {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    if (text.length === 0) return 0;
    return text.split("\n").filter((l) => l.trim() !== "").length;
  } catch {
    return 0;
  }
}

export function writeJson(name, data) {
  writeFileSync(path.join(DATA_DIR, name), JSON.stringify(data, null, 2) + "\n");
}
export function readJson(name) {
  return JSON.parse(readFileSync(path.join(DATA_DIR, name), "utf8"));
}
export function writeText(name, text) {
  writeFileSync(path.join(DATA_DIR, name), text);
}
/** 分析基线：环境变量 BASELINE，默认负责人指定的 gitea/master 7552f19 */
export const BASELINE = process.env.BASELINE || "7552f19838dc2bcf2338199b672dfe9b5584c317";
export const headSha = () => git("rev-parse", "HEAD").trim();
