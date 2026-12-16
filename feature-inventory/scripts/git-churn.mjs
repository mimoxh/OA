// git 历史：每文件 churn（增删行）、提交次数、修复类提交次数、最后修改时间、作者分布；按功能汇总。
// 只读本地历史，统计到 BASELINE（默认 7552f19）为止。重命名按 git 的 numstat 记到新路径。
// 产出 data/churn-files.json、data/churn-features.json
// 用法：node feature-inventory/scripts/git-churn.mjs
import { git, featureOf, writeJson, BASELINE, trackedFiles } from "./lib.mjs";

const SEP = "\u0001";
const raw = git("log", BASELINE, "--no-merges", "--numstat", "-M", `--format=${SEP}%H\t%ad\t%an\t%s`, "--date=short");
const files = new Map();
const feats = new Map();
const alive = new Set(trackedFiles());
const now = git("show", "-s", "--format=%ad", "--date=short", BASELINE).trim();
const daysBefore = (d) => (Date.parse(now) - Date.parse(d)) / 86400000;

let total = 0;
for (const block of raw.split(SEP).slice(1)) {
  const [head, ...lines] = block.split("\n");
  const [sha, date, author, ...subj] = head.split("\t");
  const subject = subj.join("\t");
  const isFix = /^(fix|hotfix|revert)\b|修复|回归/i.test(subject);
  total++;
  const touched = new Set();
  for (const l of lines) {
    const m = l.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    let p = m[3];
    // 重命名形如 a/{b => c}/d 或 a => b
    const brace = p.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
    if (brace) p = (brace[1] + brace[3] + brace[4]).replace(/\/\//g, "/");
    else if (p.includes(" => ")) p = p.split(" => ")[1];
    if (p.startsWith("feature-inventory/")) continue;
    const add = m[1] === "-" ? 0 : +m[1];
    const del = m[2] === "-" ? 0 : +m[2];
    const f = files.get(p) ?? { commits: 0, fixCommits: 0, added: 0, deleted: 0, last: date, first: date, authors: {}, commits30d: 0 };
    f.commits++;
    if (isFix) f.fixCommits++;
    f.added += add;
    f.deleted += del;
    if (date > f.last) f.last = date;
    if (date < f.first) f.first = date;
    f.authors[author] = (f.authors[author] ?? 0) + 1;
    if (daysBefore(date) <= 7) f.commits30d++;
    files.set(p, f);
    touched.add(featureOf(p));
    const ft = feats.get(featureOf(p)) ?? { commits: new Set(), fixCommits: new Set(), churn: 0, last: date, first: date, authors: {}, commits7d: new Set() };
    ft.churn += add + del;
    feats.set(featureOf(p), ft);
  }
  for (const id of touched) {
    const ft = feats.get(id);
    ft.commits.add(sha);
    if (isFix) ft.fixCommits.add(sha);
    if (date > ft.last) ft.last = date;
    if (date < ft.first) ft.first = date;
    ft.authors[author] = (ft.authors[author] ?? 0) + 1;
    if (daysBefore(date) <= 7) ft.commits7d.add(sha);
  }
}

const perFile = Object.fromEntries([...files].filter(([p]) => alive.has(p)).map(([p, f]) => [p, { ...f, recent7d: f.commits30d, commits30d: undefined }]));
const perFeature = Object.fromEntries(
  [...feats].map(([id, f]) => [id, { commits: f.commits.size, fixCommits: f.fixCommits.size, commits7d: f.commits7d.size, churn: f.churn, first: f.first, last: f.last, authors: f.authors }]),
);
writeJson("churn-files.json", { baseline: BASELINE, baselineDate: now, totalCommits: total, files: perFile });
writeJson("churn-features.json", { baseline: BASELINE, baselineDate: now, totalCommits: total, features: perFeature });
console.log(`commits=${total} files=${Object.keys(perFile).length} features=${Object.keys(perFeature).length}`);
