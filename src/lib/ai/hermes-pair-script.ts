/**
 * Hermes 一键配对同步脚本生成器（纯函数，无数据库依赖）。
 *
 * 运行于飞牛 NAS 宿主机（1Panel 容器挂载 /opt/data）或 Hermes 容器内，
 * 通过 `curl -fsSL '<url>' | bash` 直接执行：脚本从管道读入 bash，内置处理程序写到 /tmp 后交给解释器运行，
 * 不需要数据卷有执行权限（noexec 也能用）。
 *
 * 安全边界：
 * - 只读取各 profile .env 中的 API_SERVER_KEY（与可选 API_SERVER_MODEL_NAME）上传给 OA，其他变量一律不解析、不上传；
 * - stdout / stderr 只打印脱敏末 4 位或状态，不输出 API_SERVER_KEY、OA_MCP_KEY 或配对令牌明文；
 * - 修改 .env / config.yaml 前备份为 <file>.oa-bak-<时间>，保留原权限与属主；先校验可写再提交，避免白白消耗一次性令牌；
 * - --dry-run 只扫描并向 OA 查询计划（不上传任何 Key），不改文件、不消耗令牌。
 */
import { urlHostnameBounded } from "@/lib/url/bounded";

export type HermesPairScriptOptions = {
  syncUrl: string;
  planUrl: string;
  token: string;
  connectionName: string;
  autoGenerateKeys: boolean;
  syncMcp: boolean;
  defaultHermesDir?: string | null;
};

/** 预览脚本里代替令牌明文的占位符（真实脚本由 GET 接口按令牌下发） */
export const HERMES_PAIR_TOKEN_PLACEHOLDER = "<配对令牌：执行时由 OA 下发，预览中已隐藏>";

/** 检测 URL 是否为本机回环地址（在 NAS / 远程主机上执行时无法连通） */
export function isLoopbackBaseUrl(raw: string): boolean {
  const host = urlHostnameBounded(raw)?.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === undefined) return false;
  return host === "localhost" || host === "::1" || host === "0.0.0.0" || host.endsWith(".localhost") || /^127\./.test(host);
}

export function shQuote(v: string): string {
  return `'${v.replace(/'/g, `'"'"'`)}'`;
}

/** 一行可直接复制执行的配对命令；extraArgs 例如 ["--dry-run"] */
export function buildHermesPairCommand(scriptUrl: string, extraArgs: string[] = []): string {
  const args = extraArgs.length ? ` -s -- ${extraArgs.map((a) => (/^[A-Za-z0-9_./=-]+$/.test(a) ? a : shQuote(a))).join(" ")}` : "";
  return `curl -fsSL ${shQuote(scriptUrl)} | bash${args}`;
}

/** 令牌脱敏：hpair_••••abcd */
export function maskPairToken(token: string): string {
  return `hpair_••••${token.slice(-4)}`;
}

const singleLine = (v: string) => v.replace(/[\r\n\0]/g, " ").trim();

// 源码里用 @{ 代替 ${：三段脚本都写在 String.raw 模板中，${ 会被当成插值
const unmark = (src: string) => src.replaceAll("@{", "${");

/** 生成完整可执行的 bash 同步脚本（内置 python3 主实现 + node 兜底） */
export function buildHermesPairScript(opts: HermesPairScriptOptions): string {
  const vars = [
    `OA_SYNC_URL=${shQuote(singleLine(opts.syncUrl))}`,
    `OA_PLAN_URL=${shQuote(singleLine(opts.planUrl))}`,
    `OA_PAIR_TOKEN=${shQuote(singleLine(opts.token))}`,
    `OA_CONNECTION_NAME=${shQuote(singleLine(opts.connectionName) || "Hermes")}`,
    `DEFAULT_AUTO_GEN=${opts.autoGenerateKeys ? "1" : "0"}`,
    `DEFAULT_SYNC_MCP=${opts.syncMcp ? "1" : "0"}`,
    `DEFAULT_HERMES_DIR=${shQuote(opts.defaultHermesDir ? singleLine(opts.defaultHermesDir) : "")}`,
  ].join("\n");
  return BASH_TEMPLATE.replace("__OA_VARS__", () => vars)
    .replace("__PYTHON_WORKER__", () => PYTHON_WORKER)
    .replace("__NODE_WORKER__", () => NODE_WORKER);
}

/** 弹窗中的「查看脚本内容」：与真实脚本一致，只把令牌替换成占位符 */
export function buildHermesPairScriptPreview(opts: Omit<HermesPairScriptOptions, "token">): string {
  return buildHermesPairScript({ ...opts, token: HERMES_PAIR_TOKEN_PLACEHOLDER });
}

const BASH_TEMPLATE = unmark(String.raw`#!/usr/bin/env bash
# OA <-> Hermes 一键配对同步脚本（由 OA 生成；配对令牌短期有效、一次性使用）
# 用法：curl -fsSL '<配对地址>' | bash [-s -- 选项]，选项见 --help
# 隐私边界：只读取各 profile .env 中的 API_SERVER_KEY / API_SERVER_MODEL_NAME 上传给 OA，
#           其他环境变量（大模型 Key、数据库密码等）一律不解析、不上传；终端不打印任何密钥明文。
set -euo pipefail

__OA_VARS__

usage() {
  cat <<'USAGE'
用法：curl -fsSL '<配对地址>' | bash [-s -- 选项]

选项：
  --dry-run             只扫描并预览计划变更：不修改文件、不上传 Key、不消耗配对令牌
  --hermes-dir <路径>   指定 Hermes 数据目录（默认自动探测：1Panel 容器挂载的 /opt/data → /opt/data → $HERMES_HOME → ~/.hermes）
  --no-generate-keys    不为缺少 API_SERVER_KEY 的 profile 自动生成密钥
  --no-mcp              跳过 MCP 配置（只同步 profile 与 API_SERVER_KEY）
  -h, --help            显示本帮助
USAGE
}

die() {
  echo "错误：$*" >&2
  exit 1
}

DRY_RUN=0
AUTO_GEN="$DEFAULT_AUTO_GEN"
SYNC_MCP="$DEFAULT_SYNC_MCP"
HERMES_DIR="$DEFAULT_HERMES_DIR"
HERMES_DIR_SOURCE='OA 中填写'
DETECTED_CONTAINER=''
RUNTIME_KIND=''
RUNTIME_BIN=''
TMP_DIR=''

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dry-run) DRY_RUN=1; shift ;;
      --hermes-dir)
        [ "$#" -ge 2 ] && [ -n "$2" ] || die "--hermes-dir 需要提供目录路径"
        HERMES_DIR="$2"; HERMES_DIR_SOURCE='命令行参数'; shift 2 ;;
      --hermes-dir=*)
        HERMES_DIR="@{1#--hermes-dir=}"; HERMES_DIR_SOURCE='命令行参数'
        [ -n "$HERMES_DIR" ] || die "--hermes-dir 需要提供目录路径"
        shift ;;
      --no-generate-keys) AUTO_GEN=0; shift ;;
      --no-mcp) SYNC_MCP=0; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "未知参数 $1（使用 --help 查看用法）" ;;
    esac
  done
}

pick_runtime() {
  command -v curl >/dev/null 2>&1 || die "缺少 curl，请先安装 curl（例如 apt-get install -y curl）后重试"
  local py
  for py in python3 python; do
    if command -v "$py" >/dev/null 2>&1 && "$py" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)' </dev/null >/dev/null 2>&1; then
      RUNTIME_KIND='python'; RUNTIME_BIN="$py"; return 0
    fi
  done
  if command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 14 ? 0 : 1)' </dev/null >/dev/null 2>&1; then
    RUNTIME_KIND='node'; RUNTIME_BIN='node'; return 0
  fi
  die "缺少 python3（3.6+）或 node（14+）：请安装 python3（例如 apt-get install -y python3），或进入 Hermes 容器内执行本命令"
}

looks_like_hermes_dir() {
  [ -f "$1/.env" ] || [ -f "$1/config.yaml" ] || [ -d "$1/profiles" ]
}

detect_hermes_dir() {
  if [ -n "$HERMES_DIR" ]; then
    [ -d "$HERMES_DIR" ] || die "指定的 Hermes 目录不存在：$HERMES_DIR"
    return 0
  fi
  # 1Panel 标准部署：找挂载了 /opt/data 的 Hermes 容器，取宿主机目录（优先名称 / 镜像含 hermes 且正在运行的）
  if command -v docker >/dev/null 2>&1; then
    local cid cname cimage cstate src lc fb_dir='' fb_name='' any_dir='' any_name=''
    while IFS='|' read -r cid cname cimage cstate; do
      [ -n "$cid" ] || continue
      src="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/opt/data"}}{{.Source}}{{end}}{{end}}' "$cid" </dev/null 2>/dev/null || true)"
      [ -n "$src" ] && [ -d "$src" ] || continue
      lc="$(printf '%s %s' "$cname" "$cimage" | tr '[:upper:]' '[:lower:]')"
      case "$lc" in
        *hermes*)
          if [ "$cstate" = "running" ]; then
            HERMES_DIR="$src"; DETECTED_CONTAINER="$cname"; HERMES_DIR_SOURCE="Docker 容器 $cname 挂载的 /opt/data"; return 0
          fi
          [ -n "$fb_dir" ] || { fb_dir="$src"; fb_name="$cname"; } ;;
        *)
          if [ -z "$any_dir" ] && looks_like_hermes_dir "$src"; then any_dir="$src"; any_name="$cname"; fi ;;
      esac
    done < <(docker ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.State}}' </dev/null 2>/dev/null || true)
    if [ -n "$fb_dir" ]; then
      HERMES_DIR="$fb_dir"; DETECTED_CONTAINER="$fb_name"; HERMES_DIR_SOURCE="Docker 容器 $fb_name 挂载的 /opt/data（容器未运行）"; return 0
    fi
    if [ -n "$any_dir" ]; then
      HERMES_DIR="$any_dir"; DETECTED_CONTAINER="$any_name"; HERMES_DIR_SOURCE="Docker 容器 $any_name 挂载的 /opt/data"; return 0
    fi
  fi
  # 在 Hermes 容器内执行
  if [ -d /opt/data ] && looks_like_hermes_dir /opt/data; then
    HERMES_DIR='/opt/data'; HERMES_DIR_SOURCE='容器内 /opt/data'; return 0
  fi
  if [ -n "@{HERMES_HOME:-}" ] && [ -d "@{HERMES_HOME:-}" ]; then
    HERMES_DIR="$HERMES_HOME"; HERMES_DIR_SOURCE='环境变量 HERMES_HOME'; return 0
  fi
  if [ -n "@{HOME:-}" ] && [ -d "$HOME/.hermes" ]; then
    HERMES_DIR="$HOME/.hermes"; HERMES_DIR_SOURCE='~/.hermes'; return 0
  fi
  echo "错误：未能自动找到 Hermes 数据目录（已尝试：1Panel 容器挂载的 /opt/data、/opt/data、\$HERMES_HOME、~/.hermes）。" >&2
  echo "请用 --hermes-dir 指定，例如：curl -fsSL '<配对地址>' | bash -s -- --hermes-dir /vol1/1000/docker/hermes/data" >&2
  exit 1
}

# 令牌写进 0600 的 curl 配置文件，不出现在进程参数里
oa_post() {
  local url="$1" body="$2" out="$3"
  printf 'header = "Authorization: Bearer %s"\n' "$OA_PAIR_TOKEN" > "$TMP_DIR/curl.cfg"
  local code rc=0
  code="$(curl -sS --connect-timeout 15 --max-time 120 -o "$out" -w '%{http_code}' -X POST \
    -H 'Content-Type: application/json' -H 'Accept: application/json' \
    --config "$TMP_DIR/curl.cfg" --data-binary "@$body" "$url" </dev/null)" || rc=$?
  rm -f "$TMP_DIR/curl.cfg"
  if [ "$rc" -ne 0 ]; then
    echo "错误：无法连接 OA（curl 退出码 @{rc}）：@{url}" >&2
    echo "请确认在这台机器上可以访问该地址（OA_PUBLIC_BASE_URL 需对 NAS 可达）。本地文件未做任何修改。" >&2
    return 1
  fi
  printf '%s' "$code"
}

main() {
  umask 077
  parse_args "$@"
  pick_runtime
  detect_hermes_dir
  HERMES_DIR="$(cd "$HERMES_DIR" && pwd -P)"

  echo "============================================================"
  echo " OA <-> Hermes 一键配对同步"
  echo " 目标连接：@{OA_CONNECTION_NAME}"
  echo " Hermes 目录：@{HERMES_DIR}（@{HERMES_DIR_SOURCE}）"
  [ "$DRY_RUN" = "1" ] && echo " 模式：DRY-RUN（只预览：不修改文件、不上传 Key、不消耗配对令牌）"
  [ "$AUTO_GEN" = "1" ] || echo " 已关闭：自动补全 API_SERVER_KEY"
  [ "$SYNC_MCP" = "1" ] || echo " 已关闭：MCP 配置"
  echo "============================================================"

  TMP_DIR="$(mktemp -d "@{TMPDIR:-/tmp}/oa-hermes-pair.XXXXXX")"
  chmod 700 "$TMP_DIR"
  trap 'rm -rf "$TMP_DIR"' EXIT

  # 1Panel 常把默认 profile 的 API_SERVER_KEY 配在容器环境变量里：只过滤出 API_SERVER_* 这几项（其余变量不落盘、不上传）
  : > "$TMP_DIR/container.env"
  if [ -n "$DETECTED_CONTAINER" ] && command -v docker >/dev/null 2>&1; then
    docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$DETECTED_CONTAINER" </dev/null 2>/dev/null \
      | grep -E '^(API_SERVER_KEY|API_SERVER_MODEL_NAME|API_SERVER_ENABLED|API_SERVER_HOST)=' > "$TMP_DIR/container.env" || true
  fi

  local worker
  if [ "$RUNTIME_KIND" = "python" ]; then
    worker="$TMP_DIR/worker.py"
    cat > "$worker" <<'OA_PY_EOF'
__PYTHON_WORKER__
OA_PY_EOF
  else
    worker="$TMP_DIR/worker.mjs"
    cat > "$worker" <<'OA_JS_EOF'
__NODE_WORKER__
OA_JS_EOF
  fi

  "$RUNTIME_BIN" "$worker" scan "$HERMES_DIR" "$AUTO_GEN" "$SYNC_MCP" "$DRY_RUN" "$TMP_DIR" "$TMP_DIR/container.env" </dev/null

  local code
  if [ "$DRY_RUN" = "1" ]; then
    echo ""
    echo "正在向 OA 查询同步计划（只上传 profile 名称，不上传任何 Key）..."
    code="$(oa_post "$OA_PLAN_URL" "$TMP_DIR/names.json" "$TMP_DIR/resp.json")" || exit 1
    if [ "$code" != "200" ]; then
      "$RUNTIME_BIN" "$worker" show-error "$code" "$TMP_DIR/resp.json" </dev/null >&2 || true
      exit 1
    fi
    "$RUNTIME_BIN" "$worker" preview "$TMP_DIR" </dev/null
    echo ""
    echo "[dry-run] 预览完成：未修改任何文件，未上传 Key，配对令牌未消耗。去掉 --dry-run 重新执行即可正式同步。"
    exit 0
  fi

  echo ""
  echo "正在向 OA 提交同步..."
  code="$(oa_post "$OA_SYNC_URL" "$TMP_DIR/payload.json" "$TMP_DIR/resp.json")" || exit 1
  rm -f "$TMP_DIR/payload.json"
  if [ "$code" != "200" ]; then
    "$RUNTIME_BIN" "$worker" show-error "$code" "$TMP_DIR/resp.json" </dev/null >&2 || true
    exit 1
  fi

  if ! "$RUNTIME_BIN" "$worker" apply "$TMP_DIR" </dev/null; then
    echo "" >&2
    echo "错误：OA 已完成同步，但写入本地文件时失败（见上方提示，已修改的文件都有 .oa-bak-* 备份）。" >&2
    echo "请修复权限后在 OA「Hermes 接入」页为受影响的 profile 轮换 MCP 连接密钥并按提示手动配置。" >&2
    exit 1
  fi

  echo ""
  echo "后续步骤："
  if [ -f "$TMP_DIR/files-changed" ]; then
    echo "  1. 本次修改了 .env / config.yaml，需重启 Hermes 才会生效（脚本不会自动重启或停止任何容器 / 进程）："
    if [ -n "$DETECTED_CONTAINER" ]; then
      echo "       docker restart $DETECTED_CONTAINER      （或在 1Panel「应用」中重启 Hermes）"
    else
      echo "       重启 Hermes 网关 / 容器（例如 docker restart <Hermes 容器名>，或在 1Panel「应用」中重启）"
    fi
    echo "  2. 重启后回到 OA「设置 → AI 模型服务 → Hermes 连接」点击「测试」确认各 profile 连通。"
  else
    echo "  本次没有修改任何本地文件，无需重启 Hermes；可在 OA「设置 → AI 模型服务 → Hermes 连接」点击「测试」确认各 profile 连通。"
  fi
}

main "$@"
`);

const PYTHON_WORKER = unmark(String.raw`# -*- coding: utf-8 -*-
# OA <-> Hermes 配对同步处理程序（由 OA 生成）。只解析 .env 中下列键，其余内容原样保留、从不上传。
import datetime
import json
import os
import re
import secrets
import shutil
import stat
import sys

PROFILE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")
RESERVED = {"hermes", "default"}
READ_KEYS = {"API_SERVER_KEY", "API_SERVER_MODEL_NAME", "API_SERVER_ENABLED", "API_SERVER_HOST", "OA_MCP_KEY"}
ENV_LINE_RE = re.compile(r"^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")
MS_KEY_RE = re.compile(r"""^(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*:(.*)$""")


class MergeError(Exception):
    pass


def mask(val):
    if not val:
        return "未配置"
    return "••••" + val[-4:] if len(val) > 8 else "••••"


def unquote(raw):
    s = raw.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        inner = s[1:-1]
        if s[0] == '"':
            inner = inner.replace('\\"', '"').replace("\\\\", "\\")
        return inner
    m = re.match(r"^(.*?)\s+#.*$", s)
    return m.group(1).strip() if m else s


def read_env(path):
    out = {}
    if not os.path.isfile(path):
        return out
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            m = ENV_LINE_RE.match(line.rstrip("\r\n"))
            if m and m.group(3) in READ_KEYS:
                out[m.group(3)] = unquote(m.group(4))
    return out


def owner_of(path):
    try:
        st = os.stat(path)
        return (st.st_uid, st.st_gid)
    except OSError:
        return None


def chown(path, owner):
    if owner is None or not hasattr(os, "chown"):
        return
    try:
        os.chown(path, owner[0], owner[1])
    except OSError:
        pass


def backup(path, stamp):
    bak = path + ".oa-bak-" + stamp
    i = 1
    while os.path.exists(bak):
        bak = path + ".oa-bak-" + stamp + "-" + str(i)
        i += 1
    shutil.copy2(path, bak)
    chown(bak, owner_of(path))
    return bak


def write_file(path, content, default_mode):
    if os.path.exists(path):
        st = os.stat(path)
        mode, owner = stat.S_IMODE(st.st_mode), (st.st_uid, st.st_gid)
    else:
        mode, owner = default_mode, owner_of(os.path.dirname(path) or ".")
    tmp = path + ".oa-tmp-" + secrets.token_hex(4)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(content)
        os.chmod(tmp, mode)
        chown(tmp, owner)
        try:
            os.replace(tmp, path)
        except OSError:
            # 单文件 bind mount 无法替换：改为原地覆写（已提前备份）
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(content)
            os.unlink(tmp)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def detect_eol(text):
    return "\r\n" if "\r\n" in text else "\n"


def split_lines(text):
    lines = re.split(r"\r?\n", text)
    if lines and lines[-1] == "":
        lines.pop()
    return lines


def update_env(path, updates, stamp):
    existed = os.path.isfile(path)
    existing = ""
    if existed:
        with open(path, "r", encoding="utf-8", errors="replace", newline="") as f:
            existing = f.read()
    eol = detect_eol(existing)
    lines = split_lines(existing)
    done = set()
    out = []
    for line in lines:
        m = ENV_LINE_RE.match(line)
        if m and m.group(3) in updates:
            out.append((m.group(1) or "") + (m.group(2) or "") + m.group(3) + "=" + updates[m.group(3)])
            done.add(m.group(3))
        else:
            out.append(line)
    for k, v in updates.items():
        if k not in done:
            out.append(k + "=" + v)
    new = eol.join(out) + eol
    if existed and new == existing:
        return False, None
    bak = backup(path, stamp) if existed else None
    write_file(path, new, 0o600)
    return True, bak


def oa_block(indent, name, url, key_env):
    esc = url.replace("\\", "\\\\").replace('"', '\\"')
    return [
        indent + name + ":",
        indent + '  url: "' + esc + '"',
        indent + "  headers:",
        indent + '    Authorization: "Bearer @{' + key_env + '}"',
        indent + "  timeout: 60",
        indent + "  connect_timeout: 30",
    ]


def indent_len(line):
    return len(line) - len(line.lstrip(" \t"))


def is_filler(line):
    s = line.strip()
    return not s or s.startswith("#")


def strip_comment(s):
    return re.sub(r"\s+#.*$", "", s).strip() if not s.strip().startswith("#") else ""


def merge_mcp_yaml(content, name, url, key_env):
    """在不依赖 PyYAML 的前提下合并 mcp_servers.<name>：保留其他内容与注释，不产生重复的顶层 mcp_servers。"""
    eol = detect_eol(content)
    lines = split_lines(content)
    ms = None
    for i, line in enumerate(lines):
        if MS_KEY_RE.match(line):
            ms = i
            break
    if ms is None:
        out = list(lines)
        while out and not out[-1].strip():
            out.pop()
        if out:
            out.append("")
        out.append("mcp_servers:")
        out.extend(oa_block("  ", name, url, key_env))
        return eol.join(out) + eol

    rest = strip_comment(MS_KEY_RE.match(lines[ms]).group(1))
    end = len(lines)
    for j in range(ms + 1, len(lines)):
        if not is_filler(lines[j]) and indent_len(lines[j]) == 0:
            end = j
            break
    children = [j for j in range(ms + 1, end) if not is_filler(lines[j])]
    if rest:
        if rest in ("{}", "null", "~") and not children:
            return eol.join(lines[:ms] + ["mcp_servers:"] + oa_block("  ", name, url, key_env) + lines[ms + 1:]) + eol
        raise MergeError("config.yaml 的 mcp_servers 使用了行内写法（" + rest[:40] + "），无法安全自动合并")
    if not children:
        return eol.join(lines[:ms + 1] + oa_block("  ", name, url, key_env) + lines[ms + 1:]) + eol
    first = lines[children[0]]
    child_indent = first[:indent_len(first)]
    if first.strip().startswith("-"):
        raise MergeError("config.yaml 的 mcp_servers 不是键值映射，无法安全自动合并")
    key_re = re.compile("^" + re.escape(child_indent) + "(?:" + re.escape(name) + '|"' + re.escape(name) + '"|' + "'" + re.escape(name) + "')[ \\t]*:")
    block = oa_block(child_indent, name, url, key_env)
    hit = next((j for j in children if key_re.match(lines[j])), None)
    if hit is None:
        at = children[-1] + 1
        return eol.join(lines[:at] + block + lines[at:]) + eol
    stop = end
    for j in children:
        if j > hit and indent_len(lines[j]) <= len(child_indent):
            stop = j
            break
    while stop > hit + 1 and is_filler(lines[stop - 1]) and (not lines[stop - 1].strip() or indent_len(lines[stop - 1]) <= len(child_indent)):
        stop -= 1
    return eol.join(lines[:hit] + block + lines[stop:]) + eol


def check_yaml(original, merged, name, url):
    try:
        import yaml  # 可选：有 PyYAML 时额外校验合并结果
    except Exception:
        return
    try:
        before = yaml.safe_load(original) if original.strip() else {}
    except Exception:
        return
    try:
        after = yaml.safe_load(merged)
    except Exception:
        raise MergeError("合并后的 config.yaml 无法解析，已放弃写入")
    ok = isinstance(after, dict) and isinstance(after.get("mcp_servers"), dict) and isinstance(after["mcp_servers"].get(name), dict) and after["mcp_servers"][name].get("url") == url
    if ok and isinstance(before, dict):
        for k, v in before.items():
            if k == "mcp_servers" and isinstance(v, dict):
                ok = ok and all(after["mcp_servers"].get(s) == c for s, c in v.items() if s != name)
            elif k != "mcp_servers":
                ok = ok and after.get(k) == v
    if not ok:
        raise MergeError("合并结果校验未通过，已放弃写入 config.yaml")


def read_text(path):
    if not os.path.isfile(path):
        return ""
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as f:
        return f.read()


def update_config(path, name, url, key_env, stamp):
    existed = os.path.isfile(path)
    original = read_text(path)
    merged = merge_mcp_yaml(original, name, url, key_env)
    if existed and merged == original:
        return False, None
    check_yaml(original, merged, name, url)
    bak = backup(path, stamp) if existed else None
    write_file(path, merged, 0o644)
    return True, bak


def writable_problem(pdir, need_env, need_cfg):
    if not (need_env or need_cfg):
        return None
    if not os.access(pdir, os.W_OK):
        return "目录不可写：" + pdir
    for need, fname in ((need_env, ".env"), (need_cfg, "config.yaml")):
        p = os.path.join(pdir, fname)
        if need and os.path.exists(p) and not os.access(p, os.W_OK):
            return "文件不可写：" + p
    return None


def save_json(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)


def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def cmd_scan(hermes_dir, auto_gen, sync_mcp, dry_run, tmp, container_env_file=""):
    auto_gen, sync_mcp, dry_run = auto_gen == "1", sync_mcp == "1", dry_run == "1"
    container_env = read_env(container_env_file) if container_env_file else {}
    entries = [("default", hermes_dir)]
    ignored = []
    root = os.path.join(hermes_dir, "profiles")
    if os.path.isdir(root):
        for d in sorted(os.listdir(root)):
            full = os.path.join(root, d)
            if d.startswith(".") or not os.path.isdir(full):
                continue
            n = d.strip().lower()
            if n in RESERVED:
                ignored.append((d, "保留名称"))
            elif not PROFILE_NAME_RE.match(n):
                ignored.append((d, "名称不符合规则：1-40 位小写字母、数字、- 或 _"))
            elif any(e[0] == n for e in entries):
                ignored.append((d, "与其他目录同名（忽略大小写）"))
            else:
                entries.append((n, full))

    payload, names, plan, problems = [], [], {}, []
    print("扫描到 " + str(len(entries)) + " 个 profile：")
    for name, pdir in entries:
        env_path, cfg_path = os.path.join(pdir, ".env"), os.path.join(pdir, "config.yaml")
        env = read_env(env_path)
        from_container = False
        if name == "default" and container_env:
            for k, v in container_env.items():
                if not (env.get(k) or "").strip() and v.strip():
                    env[k] = v
                    from_container = from_container or k == "API_SERVER_KEY"
        api_key = (env.get("API_SERVER_KEY") or "").strip()
        model = (env.get("API_SERVER_MODEL_NAME") or "").strip() or None
        local_mcp = bool((env.get("OA_MCP_KEY") or "").strip())
        generate = not api_key and auto_gen
        if generate and not dry_run:
            api_key = "hermes_" + secrets.token_urlsafe(32)
        if generate:
            key_desc = "缺少 API_SERVER_KEY → " + ("将自动生成" if dry_run else "已生成新密钥（" + mask(api_key) + "），同步成功后写入 .env")
        elif api_key:
            key_desc = "读取现有 API_SERVER_KEY（" + mask(api_key) + "）" + ("，来自容器环境变量" if from_container else "")
        else:
            key_desc = "未配置 API_SERVER_KEY（已关闭自动生成）"
        print("  - " + name + "：" + key_desc)
        if name == "default":
            missing = []
            if (env.get("API_SERVER_ENABLED") or "").strip().lower() != "true":
                missing.append("API_SERVER_ENABLED=true")
            if (env.get("API_SERVER_HOST") or "").strip() != "0.0.0.0":
                missing.append("API_SERVER_HOST=0.0.0.0")
            if missing:
                print("    提示：.env 与容器环境变量中未检测到 " + " / ".join(missing) + "；如未通过容器环境变量设置，请确认 Hermes API Server 已开启并监听 0.0.0.0，否则 OA 无法连通。")
        if sync_mcp:
            try:
                merge_mcp_yaml(read_text(cfg_path), "oa", "http://oa.invalid/api/ai/mcp", "OA_MCP_KEY")
            except MergeError as exc:
                problems.append(name + "：" + str(exc) + "（可手动整理该文件，或加 --no-mcp 跳过 MCP）")
        problem = writable_problem(pdir, generate or sync_mcp, sync_mcp)
        if problem:
            problems.append(name + "：" + problem + "（请用 sudo 或在 Hermes 容器内执行）")
        payload.append({"name": name, "apiKey": api_key or None, "apiKeyGenerated": generate and not dry_run, "modelName": model, "hasLocalMcpKey": local_mcp})
        names.append({"name": name, "hasApiKey": bool(api_key), "willGenerateKey": generate, "hasLocalMcpKey": local_mcp})
        plan[name] = {"dir": pdir, "generatedApiKey": api_key if generate and not dry_run else None, "hasLocalMcpKey": local_mcp, "willGenerateKey": generate}
    if ignored:
        print("已忽略的目录：")
        for d, why in ignored:
            print("  - profiles/" + d + "（" + why + "）")
    if problems:
        out = sys.stdout if dry_run else sys.stderr
        print("", file=out)
        print(("[dry-run] 正式执行前需要处理：" if dry_run else "错误：以下问题需要先处理（尚未提交 OA，配对令牌未消耗）："), file=out)
        for p in problems:
            print("  - " + p, file=out)
        if not dry_run:
            sys.exit(1)
    save_json(os.path.join(tmp, "names.json"), {"profiles": names, "syncMcp": sync_mcp})
    save_json(os.path.join(tmp, "plan.json"), {"profiles": plan})
    if not dry_run:
        save_json(os.path.join(tmp, "payload.json"), {"hermesDir": hermes_dir, "profiles": payload, "syncMcp": sync_mcp})


def cmd_show_error(code, resp_file):
    msg = ""
    try:
        data = load_json(resp_file)
        if isinstance(data, dict) and isinstance(data.get("error"), str):
            msg = data["error"]
    except Exception:
        pass
    print("错误：OA 拒绝了请求（HTTP " + code + "）" + ("：" + msg if msg else "") + "。本地文件未做任何修改。")


MCP_PLAN = {
    "issue": "OA 将签发新的 OA_MCP_KEY，写入 .env 并合并 config.yaml 的 mcp_servers.oa",
    "keep_existing": "OA 已有启用中的 MCP 密钥，保持不变（不轮换）",
    "keep_disabled": "OA 侧 MCP 已停用，保持原状",
    "skip": "不配置 MCP",
}


VISIBILITY_LABEL = {"PRIVATE": "仅自己可见", "ALL": "全员可用"}


def agent_plan_text(agent):
    name = str(agent.get("agentName") or "")
    action = agent.get("action")
    if action == "create":
        return "将新建默认助手「" + name + "」并在 OA「消息」中建立聊天框"
    if action == "reuse":
        return "沿用已有助手「" + name + "」" + ("（" + str(agent.get("reason")) + "）" if agent.get("reason") else "，确保 OA「消息」中有聊天框")
    return "不创建助手（" + str(agent.get("reason") or "") + "）"


def cmd_preview(tmp):
    plan = load_json(os.path.join(tmp, "plan.json")).get("profiles") or {}
    resp = load_json(os.path.join(tmp, "resp.json"))
    print("")
    print("同步计划（连接：" + str(resp.get("connectionName") or "") + "）：")
    if resp.get("autoCreateAgents"):
        print("  自动创建默认助手：已开启（" + VISIBILITY_LABEL.get(resp.get("agentVisibility"), "仅自己可见") + "），已有助手的 profile 不会重复创建")
    else:
        print("  自动创建默认助手：未开启")
    for item in resp.get("profiles") or []:
        name = item.get("name")
        local = plan.get(name) or {}
        parts = ["OA 中" + ("已存在，将更新" if item.get("exists") else "不存在，将新增")]
        if local.get("willGenerateKey"):
            parts.append("将生成 API_SERVER_KEY 并写入 .env")
        parts.append(MCP_PLAN.get(item.get("mcp"), "不配置 MCP"))
        if item.get("mcp") == "keep_existing" and not local.get("hasLocalMcpKey"):
            parts.append("注意：本地 .env 没有 OA_MCP_KEY，如需重新接入请在 OA「Hermes 接入」页轮换密钥")
        if isinstance(item.get("agent"), dict):
            parts.append(agent_plan_text(item["agent"]))
        print("  - " + str(name) + "：" + "；".join(parts))
    for s in resp.get("skippedProfiles") or []:
        print("  - " + str(s.get("name")) + "：将跳过（" + str(s.get("reason")) + "）")


def cmd_apply(tmp):
    plan = load_json(os.path.join(tmp, "plan.json")).get("profiles") or {}
    resp = load_json(os.path.join(tmp, "resp.json"))
    if not resp.get("ok"):
        print("错误：" + str(resp.get("error") or "同步未成功"), file=sys.stderr)
        sys.exit(1)
    url = resp.get("mcpUrl") or ""
    server = resp.get("mcpServerName") or "oa"
    key_env = resp.get("mcpKeyEnv") or "OA_MCP_KEY"
    mcp = {x.get("profileName"): x for x in (resp.get("mcpConfigs") or []) if isinstance(x, dict)}
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    failed = False
    any_changed = False
    print("")
    print("OA 同步成功，正在写入本地配置：")
    for name, info in plan.items():
        item = mcp.get(name) or {}
        action = item.get("action") or "skipped"
        updates = {}
        if info.get("generatedApiKey"):
            updates["API_SERVER_KEY"] = info["generatedApiKey"]
        if action == "issued" and item.get("mcpKey"):
            updates[key_env] = item["mcpKey"]
        notes = []
        try:
            if updates:
                changed, bak = update_env(os.path.join(info["dir"], ".env"), updates, stamp)
                if changed:
                    any_changed = True
                    notes.append(".env 已更新 " + "/".join(updates.keys()) + ("（备份：" + os.path.basename(bak) + "）" if bak else "（新建）"))
            if action == "issued" and url:
                changed, bak = update_config(os.path.join(info["dir"], "config.yaml"), server, url, key_env, stamp)
                if changed:
                    any_changed = True
                    notes.append("config.yaml 已合并 mcp_servers." + server + ("（备份：" + os.path.basename(bak) + "）" if bak else "（新建）"))
                else:
                    notes.append("config.yaml 已是最新")
        except (OSError, MergeError) as exc:
            failed = True
            notes.append("写入失败：" + str(exc))
        if action == "issued":
            notes.append("MCP 已启用（" + str(item.get("keyMask") or "") + "）")
        elif action == "kept_existing":
            notes.append("MCP 保留 OA 已有密钥（" + str(item.get("keyMask") or "") + "），未覆写")
            if not info.get("hasLocalMcpKey"):
                notes.append("注意：本地 .env 没有 OA_MCP_KEY，如需重新接入请在 OA「Hermes 接入」页轮换密钥")
        elif action == "kept_disabled":
            notes.append("OA 侧 MCP 已停用，保持原状")
        if not notes:
            notes.append("本地无需改动")
        print("  - " + name + "：" + "；".join(notes))
    s = resp.get("summary") or {}
    print("")
    print("汇总：新增 " + str(len(s.get("createdProfiles") or [])) + " 个、更新 " + str(len(s.get("updatedProfiles") or [])) + " 个 profile；MCP 新配置 " + str(len(s.get("mcpIssued") or [])) + " 个、保留已有 " + str(len(s.get("mcpKeptExisting") or [])) + " 个。")
    if s.get("autoCreateAgents"):
        agents = [a for a in (s.get("agents") or []) if isinstance(a, dict)]
        created = [str(a.get("agentName")) for a in agents if a.get("status") == "created"]
        reused = [a for a in agents if a.get("status") == "reused"]
        chats = len([a for a in agents if a.get("hasChat")])
        print("助手：新建 " + str(len(created)) + " 个" + ("（" + "、".join(created) + "）" if created else "") + "、沿用 " + str(len(reused)) + " 个；OA「消息」中已为签发人准备好 " + str(chats) + " 个聊天框，打开即可对话。")
        for a in agents:
            if a.get("reason"):
                print("  - " + str(a.get("profileName")) + "：" + str(a.get("reason")))
    if any_changed:
        save_json(os.path.join(tmp, "files-changed"), True)
    if failed:
        sys.exit(1)


def main():
    cmd, args = sys.argv[1], sys.argv[2:]
    try:
        if cmd == "scan":
            cmd_scan(*args)
        elif cmd == "preview":
            cmd_preview(*args)
        elif cmd == "show-error":
            cmd_show_error(*args)
        elif cmd == "apply":
            cmd_apply(*args)
        else:
            sys.exit(2)
    except (OSError, ValueError) as exc:
        # 只输出异常类型与路径信息，不回显文件内容
        print("错误：" + exc.__class__.__name__ + "：" + str(getattr(exc, "filename", "") or exc), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()`);

const NODE_WORKER = unmark(String.raw`// OA <-> Hermes 配对同步处理程序（node 兜底实现，与 python 版行为一致）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const RESERVED = new Set(["hermes", "default"]);
const READ_KEYS = new Set(["API_SERVER_KEY", "API_SERVER_MODEL_NAME", "API_SERVER_ENABLED", "API_SERVER_HOST", "OA_MCP_KEY"]);
const ENV_LINE_RE = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
const MS_KEY_RE = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*:(.*)$/;

class MergeError extends Error {}

const mask = (v) => (!v ? "未配置" : v.length > 8 ? "••••" + v.slice(-4) : "••••");
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const detectEol = (t) => (t.includes("\r\n") ? "\r\n" : "\n");
const splitLines = (t) => { const l = t.split(/\r?\n/); if (l.length && l[l.length - 1] === "") l.pop(); return l; };
const indentLen = (l) => l.length - l.replace(/^[ \t]+/, "").length;
const isFiller = (l) => { const s = l.trim(); return !s || s.startsWith("#"); };
const escRe = (s) => s.replace(/[.*+?^@{}()|[\]\\]/g, "\\$&");

function unquote(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === "'" || s[0] === '"')) {
    let inner = s.slice(1, -1);
    if (s[0] === '"') inner = inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    return inner;
  }
  const m = /^(.*?)\s+#.*$/.exec(s);
  return m ? m[1].trim() : s;
}

function readEnv(p) {
  const out = {};
  if (!isFile(p)) return out;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = ENV_LINE_RE.exec(line);
    if (m && READ_KEYS.has(m[3])) out[m[3]] = unquote(m[4]);
  }
  return out;
}

const readText = (p) => (isFile(p) ? fs.readFileSync(p, "utf8") : "");
const ownerOf = (p) => { try { const st = fs.statSync(p); return [st.uid, st.gid]; } catch { return null; } };
const chown = (p, o) => { if (o && typeof fs.chownSync === "function") { try { fs.chownSync(p, o[0], o[1]); } catch {} } };

function backup(p, stamp) {
  let bak = p + ".oa-bak-" + stamp;
  for (let i = 1; fs.existsSync(bak); i++) bak = p + ".oa-bak-" + stamp + "-" + i;
  fs.copyFileSync(p, bak);
  try { fs.chmodSync(bak, fs.statSync(p).mode & 0o777); } catch {}
  chown(bak, ownerOf(p));
  return bak;
}

function writeFile(p, content, defaultMode) {
  let mode = defaultMode;
  let owner = ownerOf(path.dirname(p));
  if (fs.existsSync(p)) { const st = fs.statSync(p); mode = st.mode & 0o777; owner = [st.uid, st.gid]; }
  const tmp = p + ".oa-tmp-" + crypto.randomBytes(4).toString("hex");
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { fs.chmodSync(tmp, mode); } catch {}
    chown(tmp, owner);
    try {
      fs.renameSync(tmp, p);
    } catch {
      fs.writeFileSync(p, content, "utf8");
    }
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function updateEnv(p, updates, stamp) {
  const existed = isFile(p);
  const existing = existed ? fs.readFileSync(p, "utf8") : "";
  const eol = detectEol(existing);
  const done = new Set();
  const out = splitLines(existing).map((line) => {
    const m = ENV_LINE_RE.exec(line);
    if (m && Object.prototype.hasOwnProperty.call(updates, m[3])) { done.add(m[3]); return (m[1] || "") + (m[2] || "") + m[3] + "=" + updates[m[3]]; }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) if (!done.has(k)) out.push(k + "=" + v);
  const next = out.join(eol) + eol;
  if (existed && next === existing) return [false, null];
  const bak = existed ? backup(p, stamp) : null;
  writeFile(p, next, 0o600);
  return [true, bak];
}

function oaBlock(indent, name, url, keyEnv) {
  const esc = url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return [indent + name + ":", indent + '  url: "' + esc + '"', indent + "  headers:", indent + '    Authorization: "Bearer @{' + keyEnv + '}"', indent + "  timeout: 60", indent + "  connect_timeout: 30"];
}

function stripComment(s) {
  return s.trim().startsWith("#") ? "" : s.replace(/\s+#.*$/, "").trim();
}

export function mergeMcpYaml(content, name, url, keyEnv) {
  const eol = detectEol(content);
  const lines = splitLines(content);
  const ms = lines.findIndex((l) => MS_KEY_RE.test(l));
  if (ms < 0) {
    const out = [...lines];
    while (out.length && !out[out.length - 1].trim()) out.pop();
    if (out.length) out.push("");
    out.push("mcp_servers:", ...oaBlock("  ", name, url, keyEnv));
    return out.join(eol) + eol;
  }
  const rest = stripComment(MS_KEY_RE.exec(lines[ms])[1]);
  let end = lines.length;
  for (let j = ms + 1; j < lines.length; j++) if (!isFiller(lines[j]) && indentLen(lines[j]) === 0) { end = j; break; }
  const children = [];
  for (let j = ms + 1; j < end; j++) if (!isFiller(lines[j])) children.push(j);
  if (rest) {
    if (["{}", "null", "~"].includes(rest) && !children.length) return [...lines.slice(0, ms), "mcp_servers:", ...oaBlock("  ", name, url, keyEnv), ...lines.slice(ms + 1)].join(eol) + eol;
    throw new MergeError("config.yaml 的 mcp_servers 使用了行内写法（" + rest.slice(0, 40) + "），无法安全自动合并");
  }
  if (!children.length) return [...lines.slice(0, ms + 1), ...oaBlock("  ", name, url, keyEnv), ...lines.slice(ms + 1)].join(eol) + eol;
  const first = lines[children[0]];
  const childIndent = first.slice(0, indentLen(first));
  if (first.trim().startsWith("-")) throw new MergeError("config.yaml 的 mcp_servers 不是键值映射，无法安全自动合并");
  const keyRe = new RegExp("^" + escRe(childIndent) + "(?:" + escRe(name) + '|"' + escRe(name) + '"|' + "'" + escRe(name) + "')[ \\t]*:");
  const block = oaBlock(childIndent, name, url, keyEnv);
  const hit = children.find((j) => keyRe.test(lines[j]));
  if (hit === undefined) {
    const at = children[children.length - 1] + 1;
    return [...lines.slice(0, at), ...block, ...lines.slice(at)].join(eol) + eol;
  }
  let stop = end;
  for (const j of children) if (j > hit && indentLen(lines[j]) <= childIndent.length) { stop = j; break; }
  while (stop > hit + 1 && isFiller(lines[stop - 1]) && (!lines[stop - 1].trim() || indentLen(lines[stop - 1]) <= childIndent.length)) stop--;
  return [...lines.slice(0, hit), ...block, ...lines.slice(stop)].join(eol) + eol;
}

function updateConfig(p, name, url, keyEnv, stamp) {
  const existed = isFile(p);
  const original = readText(p);
  const merged = mergeMcpYaml(original, name, url, keyEnv);
  if (existed && merged === original) return [false, null];
  const bak = existed ? backup(p, stamp) : null;
  writeFile(p, merged, 0o644);
  return [true, bak];
}

function canWrite(p) { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; } }

function writableProblem(dir, needEnv, needCfg) {
  if (!needEnv && !needCfg) return null;
  if (!canWrite(dir)) return "目录不可写：" + dir;
  for (const [need, f] of [[needEnv, ".env"], [needCfg, "config.yaml"]]) {
    const p = path.join(dir, f);
    if (need && fs.existsSync(p) && !canWrite(p)) return "文件不可写：" + p;
  }
  return null;
}

const saveJson = (p, data) => fs.writeFileSync(p, JSON.stringify(data), { mode: 0o600 });
const loadJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

function scan(hermesDir, autoGenS, syncMcpS, dryRunS, tmp, containerEnvFile = "") {
  const autoGen = autoGenS === "1", syncMcp = syncMcpS === "1", dryRun = dryRunS === "1";
  const containerEnv = containerEnvFile ? readEnv(containerEnvFile) : {};
  const entries = [["default", hermesDir]];
  const ignored = [];
  const root = path.join(hermesDir, "profiles");
  if (isDir(root)) {
    for (const d of fs.readdirSync(root).sort()) {
      const full = path.join(root, d);
      if (d.startsWith(".") || !isDir(full)) continue;
      const n = d.trim().toLowerCase();
      if (RESERVED.has(n)) ignored.push([d, "保留名称"]);
      else if (!PROFILE_NAME_RE.test(n)) ignored.push([d, "名称不符合规则：1-40 位小写字母、数字、- 或 _"]);
      else if (entries.some((e) => e[0] === n)) ignored.push([d, "与其他目录同名（忽略大小写）"]);
      else entries.push([n, full]);
    }
  }
  const payload = [], names = [], plan = {}, problems = [];
  console.log("扫描到 " + entries.length + " 个 profile：");
  for (const [name, dir] of entries) {
    const envPath = path.join(dir, ".env"), cfgPath = path.join(dir, "config.yaml");
    const env = readEnv(envPath);
    let fromContainer = false;
    if (name === "default") {
      for (const [k, v] of Object.entries(containerEnv)) {
        if (!(env[k] || "").trim() && v.trim()) { env[k] = v; fromContainer = fromContainer || k === "API_SERVER_KEY"; }
      }
    }
    let apiKey = (env.API_SERVER_KEY || "").trim();
    const model = (env.API_SERVER_MODEL_NAME || "").trim() || null;
    const localMcp = !!(env.OA_MCP_KEY || "").trim();
    const generate = !apiKey && autoGen;
    if (generate && !dryRun) apiKey = "hermes_" + crypto.randomBytes(32).toString("base64url");
    const keyDesc = generate
      ? "缺少 API_SERVER_KEY → " + (dryRun ? "将自动生成" : "已生成新密钥（" + mask(apiKey) + "），同步成功后写入 .env")
      : apiKey ? "读取现有 API_SERVER_KEY（" + mask(apiKey) + "）" + (fromContainer ? "，来自容器环境变量" : "") : "未配置 API_SERVER_KEY（已关闭自动生成）";
    console.log("  - " + name + "：" + keyDesc);
    if (name === "default") {
      const missing = [];
      if ((env.API_SERVER_ENABLED || "").trim().toLowerCase() !== "true") missing.push("API_SERVER_ENABLED=true");
      if ((env.API_SERVER_HOST || "").trim() !== "0.0.0.0") missing.push("API_SERVER_HOST=0.0.0.0");
      if (missing.length) console.log("    提示：.env 与容器环境变量中未检测到 " + missing.join(" / ") + "；如未通过容器环境变量设置，请确认 Hermes API Server 已开启并监听 0.0.0.0，否则 OA 无法连通。");
    }
    if (syncMcp) {
      try { mergeMcpYaml(readText(cfgPath), "oa", "http://oa.invalid/api/ai/mcp", "OA_MCP_KEY"); }
      catch (e) { problems.push(name + "：" + e.message + "（可手动整理该文件，或加 --no-mcp 跳过 MCP）"); }
    }
    const problem = writableProblem(dir, generate || syncMcp, syncMcp);
    if (problem) problems.push(name + "：" + problem + "（请用 sudo 或在 Hermes 容器内执行）");
    payload.push({ name, apiKey: apiKey || null, apiKeyGenerated: generate && !dryRun, modelName: model, hasLocalMcpKey: localMcp });
    names.push({ name, hasApiKey: !!apiKey, willGenerateKey: generate, hasLocalMcpKey: localMcp });
    plan[name] = { dir, generatedApiKey: generate && !dryRun ? apiKey : null, hasLocalMcpKey: localMcp, willGenerateKey: generate };
  }
  if (ignored.length) {
    console.log("已忽略的目录：");
    for (const [d, why] of ignored) console.log("  - profiles/" + d + "（" + why + "）");
  }
  if (problems.length) {
    const out = dryRun ? console.log : console.error;
    out("");
    out(dryRun ? "[dry-run] 正式执行前需要处理：" : "错误：以下问题需要先处理（尚未提交 OA，配对令牌未消耗）：");
    for (const p of problems) out("  - " + p);
    if (!dryRun) process.exit(1);
  }
  saveJson(path.join(tmp, "names.json"), { profiles: names, syncMcp });
  saveJson(path.join(tmp, "plan.json"), { profiles: plan });
  if (!dryRun) saveJson(path.join(tmp, "payload.json"), { hermesDir, profiles: payload, syncMcp });
}

function showError(code, respFile) {
  let msg = "";
  try { const d = loadJson(respFile); if (d && typeof d.error === "string") msg = d.error; } catch {}
  console.log("错误：OA 拒绝了请求（HTTP " + code + "）" + (msg ? "：" + msg : "") + "。本地文件未做任何修改。");
}

const MCP_PLAN = {
  issue: "OA 将签发新的 OA_MCP_KEY，写入 .env 并合并 config.yaml 的 mcp_servers.oa",
  keep_existing: "OA 已有启用中的 MCP 密钥，保持不变（不轮换）",
  keep_disabled: "OA 侧 MCP 已停用，保持原状",
  skip: "不配置 MCP",
};

const VISIBILITY_LABEL = { PRIVATE: "仅自己可见", ALL: "全员可用" };

function agentPlanText(agent) {
  const name = agent.agentName || "";
  if (agent.action === "create") return "将新建默认助手「" + name + "」并在 OA「消息」中建立聊天框";
  if (agent.action === "reuse") return "沿用已有助手「" + name + "」" + (agent.reason ? "（" + agent.reason + "）" : "，确保 OA「消息」中有聊天框");
  return "不创建助手（" + (agent.reason || "") + "）";
}

function preview(tmp) {
  const plan = loadJson(path.join(tmp, "plan.json")).profiles || {};
  const resp = loadJson(path.join(tmp, "resp.json"));
  console.log("");
  console.log("同步计划（连接：" + (resp.connectionName || "") + "）：");
  if (resp.autoCreateAgents) console.log("  自动创建默认助手：已开启（" + (VISIBILITY_LABEL[resp.agentVisibility] || "仅自己可见") + "），已有助手的 profile 不会重复创建");
  else console.log("  自动创建默认助手：未开启");
  for (const item of resp.profiles || []) {
    const local = plan[item.name] || {};
    const parts = ["OA 中" + (item.exists ? "已存在，将更新" : "不存在，将新增")];
    if (local.willGenerateKey) parts.push("将生成 API_SERVER_KEY 并写入 .env");
    parts.push(MCP_PLAN[item.mcp] || "不配置 MCP");
    if (item.mcp === "keep_existing" && !local.hasLocalMcpKey) parts.push("注意：本地 .env 没有 OA_MCP_KEY，如需重新接入请在 OA「Hermes 接入」页轮换密钥");
    if (item.agent && typeof item.agent === "object") parts.push(agentPlanText(item.agent));
    console.log("  - " + item.name + "：" + parts.join("；"));
  }
  for (const s of resp.skippedProfiles || []) console.log("  - " + s.name + "：将跳过（" + s.reason + "）");
}

function apply(tmp) {
  const plan = loadJson(path.join(tmp, "plan.json")).profiles || {};
  const resp = loadJson(path.join(tmp, "resp.json"));
  if (!resp.ok) { console.error("错误：" + (resp.error || "同步未成功")); process.exit(1); }
  const url = resp.mcpUrl || "", server = resp.mcpServerName || "oa", keyEnv = resp.mcpKeyEnv || "OA_MCP_KEY";
  const mcp = Object.fromEntries((resp.mcpConfigs || []).map((x) => [x.profileName, x]));
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  let failed = false;
  let anyChanged = false;
  console.log("");
  console.log("OA 同步成功，正在写入本地配置：");
  for (const [name, info] of Object.entries(plan)) {
    const item = mcp[name] || {};
    const action = item.action || "skipped";
    const updates = {};
    if (info.generatedApiKey) updates.API_SERVER_KEY = info.generatedApiKey;
    if (action === "issued" && item.mcpKey) updates[keyEnv] = item.mcpKey;
    const notes = [];
    try {
      if (Object.keys(updates).length) {
        const [changed, bak] = updateEnv(path.join(info.dir, ".env"), updates, stamp);
        anyChanged = anyChanged || changed;
        if (changed) notes.push(".env 已更新 " + Object.keys(updates).join("/") + (bak ? "（备份：" + path.basename(bak) + "）" : "（新建）"));
      }
      if (action === "issued" && url) {
        const [changed, bak] = updateConfig(path.join(info.dir, "config.yaml"), server, url, keyEnv, stamp);
        anyChanged = anyChanged || changed;
        notes.push(changed ? "config.yaml 已合并 mcp_servers." + server + (bak ? "（备份：" + path.basename(bak) + "）" : "（新建）") : "config.yaml 已是最新");
      }
    } catch (e) {
      failed = true;
      notes.push("写入失败：" + (e && e.message ? e.message : String(e)));
    }
    if (action === "issued") notes.push("MCP 已启用（" + (item.keyMask || "") + "）");
    else if (action === "kept_existing") {
      notes.push("MCP 保留 OA 已有密钥（" + (item.keyMask || "") + "），未覆写");
      if (!info.hasLocalMcpKey) notes.push("注意：本地 .env 没有 OA_MCP_KEY，如需重新接入请在 OA「Hermes 接入」页轮换密钥");
    } else if (action === "kept_disabled") notes.push("OA 侧 MCP 已停用，保持原状");
    if (!notes.length) notes.push("本地无需改动");
    console.log("  - " + name + "：" + notes.join("；"));
  }
  const s = resp.summary || {};
  const n = (a) => (a || []).length;
  console.log("");
  console.log("汇总：新增 " + n(s.createdProfiles) + " 个、更新 " + n(s.updatedProfiles) + " 个 profile；MCP 新配置 " + n(s.mcpIssued) + " 个、保留已有 " + n(s.mcpKeptExisting) + " 个。");
  if (s.autoCreateAgents) {
    const agents = (s.agents || []).filter((a) => a && typeof a === "object");
    const created = agents.filter((a) => a.status === "created").map((a) => a.agentName);
    const reused = agents.filter((a) => a.status === "reused").length;
    const chats = agents.filter((a) => a.hasChat).length;
    console.log("助手：新建 " + created.length + " 个" + (created.length ? "（" + created.join("、") + "）" : "") + "、沿用 " + reused + " 个；OA「消息」中已为签发人准备好 " + chats + " 个聊天框，打开即可对话。");
    for (const a of agents) if (a.reason) console.log("  - " + a.profileName + "：" + a.reason);
  }
  if (anyChanged) saveJson(path.join(tmp, "files-changed"), true);
  if (failed) process.exit(1);
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "scan") scan(...args);
  else if (cmd === "preview") preview(...args);
  else if (cmd === "show-error") showError(...args);
  else if (cmd === "apply") apply(...args);
  else if (cmd) process.exit(2);
} catch (e) {
  console.error("错误：" + (e && e.code ? e.code + "：" + (e.path || "") : e && e.message ? e.message : String(e)));
  process.exit(1);
}`);
