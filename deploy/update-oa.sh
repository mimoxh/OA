#!/usr/bin/env bash
# OA 飞牛 NAS / Linux 宿主机择优拉取与平滑更新脚本
#
# 功能：
#   1. 读取同目录 .env 中的 OA_IMAGE_PRIMARY（主源）与 OA_IMAGE_FALLBACK（备源）
#   2. 自动择优拉取：优先主源，未配置/不可达/拉取失败时自动回退备源
#   3. 增量检测：对比拉取到的镜像 ID 与运行中容器的镜像 ID，无变化则直接退出不重启
#   4. 安全重建与自动回滚：更新前打 oa-suite:rollback 回滚标签；原地安全更新 .env 中 OA_IMAGE；
#      执行 docker compose up -d 并轮询本机 /health；若启动或健康检查超时，自动回滚并打印容器日志摘要
#   5. 手动运行；OA 里的一键更新或飞牛面板不可用时用它兜底（无交互、时间戳日志、防并发锁文件）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DEPLOY_DIR="${SCRIPT_DIR}"
ENV_FILE=""
COMPOSE_FILE=""
TAG_OVERRIDE=""
SOURCE_MODE="auto"
DRY_RUN="false"
CHECK_ONLY="false"
FORCE_RECREATE="false"
NO_LOCK="false"
PULL_TIMEOUT_OVERRIDE=""
HEALTH_TIMEOUT_OVERRIDE=""
ROLLBACK_TAG="oa-suite:rollback"

LOCK_DIR_CREATED=""
LOCK_FD_OPEN="false"

log() {
  local level="$1"
  shift
  printf '[%s] [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "${level}" "$*"
}

log_info() { log "INFO" "$@"; }
log_warn() { log "WARN" "$@"; }
log_error() { log "ERROR" "$@" >&2; }

print_help() {
  cat <<'EOF'
用法：
  ./update-oa.sh [选项]

说明：
  放在与 docker-compose.yml、.env 相同的部署目录（如 /vol1/1000/docker/oa/）下运行。
  优先从 .env 中的 OA_IMAGE_PRIMARY（主源）拉取镜像，不可达时自动回退
  OA_IMAGE_FALLBACK（备源）；检测到新镜像后安全重建容器并校验 /health，异常自动回滚。

选项：
  -t, --tag <tag>              临时覆盖目标标签（默认读取 .env 中的 OA_IMAGE_TAG 或 latest）
  -s, --source <mode>          指定镜像源：auto（默认，主源优先失败回退备源）| primary | fallback
      --dir <path>             指定部署目录（默认脚本所在目录）
      --env-file <path>        指定 .env 文件路径（默认 <dir>/.env）
      --compose-file <path>    指定 docker-compose.yml 路径（默认 <dir>/docker-compose.yml）
      --pull-timeout <sec>     单次 docker pull 超时秒数（默认读取 .env OA_PULL_TIMEOUT 或 300）
      --health-timeout <sec>   重建后等待 /health 就绪的超时秒数（默认 OA_HEALTH_TIMEOUT 或 90）
      --dry-run                演练模式：仅展示候选源与拟执行动作，不拉取、不改 .env、不重启
      --check-only             仅拉取检测是否有新版本镜像，不修改 .env、不重启容器
      --force                  即使镜像 ID 无变化也强制执行 docker compose up -d 与健康检查
      --no-lock                跳过并发锁文件（仅调试使用）
  -h, --help                   显示此帮助

示例：
  ./update-oa.sh                        # 默认择优拉取并平滑更新
  ./update-oa.sh --dry-run              # 演练检查配置与候选镜像地址
  ./update-oa.sh --check-only           # 仅检查有无新镜像，不重启容器
  ./update-oa.sh --tag 0.1.7            # 切换到指定版本标签
  ./update-oa.sh --source fallback      # 强制从备源拉取
EOF
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h|--help)
        print_help
        exit 0
        ;;
      -t|--tag)
        [ "$#" -ge 2 ] || { log_error "参数 $1 缺少取值"; exit 2; }
        TAG_OVERRIDE="$2"
        shift 2
        ;;
      --tag=*)
        TAG_OVERRIDE="${1#--tag=}"
        shift
        ;;
      -s|--source)
        [ "$#" -ge 2 ] || { log_error "参数 $1 缺少取值"; exit 2; }
        SOURCE_MODE="$2"
        shift 2
        ;;
      --source=*)
        SOURCE_MODE="${1#--source=}"
        shift
        ;;
      --dir)
        [ "$#" -ge 2 ] || { log_error "参数 $1 缺少取值"; exit 2; }
        DEPLOY_DIR="$2"
        shift 2
        ;;
      --dir=*)
        DEPLOY_DIR="${1#--dir=}"
        shift
        ;;
      --env-file)
        [ "$#" -ge 2 ] || { log_error "参数 $1 缺少取值"; exit 2; }
        ENV_FILE="$2"
        shift 2
        ;;
      --env-file=*)
        ENV_FILE="${1#--env-file=}"
        shift
        ;;
      --compose-file)
        [ "$#" -ge 2 ] || { log_error "参数 $1 缺少取值"; exit 2; }
        COMPOSE_FILE="$2"
        shift 2
        ;;
      --compose-file=*)
        COMPOSE_FILE="${1#--compose-file=}"
        shift
        ;;
      --pull-timeout)
        [ "$#" -ge 2 ] || { log_error "参数 $1 缺少取值"; exit 2; }
        PULL_TIMEOUT_OVERRIDE="$2"
        shift 2
        ;;
      --pull-timeout=*)
        PULL_TIMEOUT_OVERRIDE="${1#--pull-timeout=}"
        shift
        ;;
      --health-timeout)
        [ "$#" -ge 2 ] || { log_error "参数 $1 缺少取值"; exit 2; }
        HEALTH_TIMEOUT_OVERRIDE="$2"
        shift 2
        ;;
      --health-timeout=*)
        HEALTH_TIMEOUT_OVERRIDE="${1#--health-timeout=}"
        shift
        ;;
      --dry-run)
        DRY_RUN="true"
        shift
        ;;
      --check-only)
        CHECK_ONLY="true"
        shift
        ;;
      --force)
        FORCE_RECREATE="true"
        shift
        ;;
      --no-lock)
        NO_LOCK="true"
        shift
        ;;
      *)
        log_error "未知参数：$1（使用 --help 查看用法）"
        exit 2
        ;;
    esac
  done

  case "${SOURCE_MODE}" in
    auto|primary|fallback) ;;
    *)
      log_error "--source 仅支持 auto | primary | fallback，收到：${SOURCE_MODE}"
      exit 2
      ;;
  esac
}

cleanup() {
  if [ -n "${LOCK_DIR_CREATED}" ] && [ -d "${LOCK_DIR_CREATED}" ]; then
    rm -rf "${LOCK_DIR_CREATED}" 2>/dev/null || true
  fi
  if [ "${LOCK_FD_OPEN}" = "true" ]; then
    exec 9>&- 2>/dev/null || true
  fi
}

trap cleanup EXIT

acquire_lock() {
  if [ "${NO_LOCK}" = "true" ] || [ "${DRY_RUN}" = "true" ]; then
    return 0
  fi

  local lock_file="${DEPLOY_DIR}/.update-oa.lock"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"${lock_file}"
    LOCK_FD_OPEN="true"
    if ! flock -n 9; then
      log_warn "已有另一个 update-oa.sh 实例正在运行（锁文件：${lock_file}），本次跳过"
      exit 0
    fi
    return 0
  fi

  # 无 flock 时的原子 mkdir 锁回退
  local lock_dir="${lock_file}.d"
  if mkdir "${lock_dir}" 2>/dev/null; then
    printf '%s\n' "$$" > "${lock_dir}/pid"
    LOCK_DIR_CREATED="${lock_dir}"
    return 0
  fi

  if [ -f "${lock_dir}/pid" ]; then
    local old_pid
    old_pid="$(cat "${lock_dir}/pid" 2>/dev/null || true)"
    if [ -n "${old_pid}" ] && ! kill -0 "${old_pid}" 2>/dev/null; then
      rm -rf "${lock_dir}" 2>/dev/null || true
      if mkdir "${lock_dir}" 2>/dev/null; then
        printf '%s\n' "$$" > "${lock_dir}/pid"
        LOCK_DIR_CREATED="${lock_dir}"
        return 0
      fi
    fi
  fi

  log_warn "已有另一个 update-oa.sh 实例正在运行（锁目录：${lock_dir}），本次跳过"
  exit 0
}

# 安全读取 .env 键值（绝不 source，不执行任何 shell 表达式，兼容 CRLF 与引号）
read_env_value() {
  local file="$1"
  local target_key="$2"
  local result=""
  local raw_line line key val

  while IFS= read -r raw_line || [ -n "${raw_line}" ]; do
    line="${raw_line%$'\r'}"
    # 去掉前导空白
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "${line}" ] && continue
    case "${line}" in
      \#*) continue ;;
      export\ *) line="${line#export }" ; line="${line#"${line%%[![:space:]]*}"}" ;;
    esac
    case "${line}" in
      *=*)
        key="${line%%=*}"
        # 去掉 key 尾部空白
        key="${key%"${key##*[![:space:]]}"}"
        if [ "${key}" = "${target_key}" ]; then
          val="${line#*=}"
          # 去掉值首尾空白
          val="${val#"${val%%[![:space:]]*}"}"
          val="${val%"${val##*[![:space:]]}"}"
          # 去掉成对单/双引号
          if [ "${#val}" -ge 2 ]; then
            case "${val}" in
              \"*\") val="${val#\"}" ; val="${val%\"}" ;;
              \'*\') val="${val#\'}" ; val="${val%\'}" ;;
            esac
          fi
          result="${val}"
        fi
        ;;
    esac
  done < "${file}"

  printf '%s' "${result}"
}

# 安全原地更新 .env 中单个键值：保留所有注释、空行、其他配置项与原文件权限
update_env_var() {
  local file="$1"
  local target_key="$2"
  local new_value="$3"
  local dir tmp_file
  dir="$(dirname "${file}")"
  tmp_file="$(mktemp "${dir}/.env.update.XXXXXX")"

  local found="false"
  local raw_line line stripped key suffix has_cr="false"

  while IFS= read -r raw_line || [ -n "${raw_line}" ]; do
    suffix=""
    if [ "${raw_line%$'\r'}" != "${raw_line}" ]; then
      line="${raw_line%$'\r'}"
      suffix=$'\r'
      has_cr="true"
    else
      line="${raw_line}"
    fi

    stripped="${line#"${line%%[![:space:]]*}"}"
    if [[ "${stripped}" =~ ^(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*= ]]; then
      key="${BASH_REMATCH[2]}"
      if [ "${key}" = "${target_key}" ]; then
        if [ -n "${BASH_REMATCH[1]}" ]; then
          printf 'export %s=%s%s\n' "${target_key}" "${new_value}" "${suffix}" >> "${tmp_file}"
        else
          printf '%s=%s%s\n' "${target_key}" "${new_value}" "${suffix}" >> "${tmp_file}"
        fi
        found="true"
        continue
      fi
    fi

    printf '%s%s\n' "${line}" "${suffix}" >> "${tmp_file}"
  done < "${file}"

  if [ "${found}" = "false" ]; then
    if [ "${has_cr}" = "true" ]; then
      printf '%s=%s\r\n' "${target_key}" "${new_value}" >> "${tmp_file}"
    else
      printf '%s=%s\n' "${target_key}" "${new_value}" >> "${tmp_file}"
    fi
  fi

  # 保留原文件权限（如 600）
  if chmod --reference="${file}" "${tmp_file}" 2>/dev/null; then
    :
  else
    local mode
    mode="$(stat -c '%a' "${file}" 2>/dev/null || stat -f '%Lp' "${file}" 2>/dev/null || true)"
    [ -n "${mode}" ] && chmod "${mode}" "${tmp_file}" 2>/dev/null || true
  fi

  mv -f "${tmp_file}" "${file}"
}

# 组合镜像仓库地址与标签（正确处理 host:port/owner/repo 中的冒号端口号）
build_image_ref() {
  local raw_repo="$1"
  local tag="$2"
  local repo="${raw_repo%/}"

  # 若已显式锁定 @sha256:... 则保持原样
  case "${repo}" in
    *@*)
      printf '%s' "${repo}"
      return 0
      ;;
  esac

  local last_segment="${repo##*/}"
  if [[ "${last_segment}" == *:* ]]; then
    # 剥离末段自带的 :tag 后统一追加目标 tag
    local base_prefix="${repo%/*}"
    local name_only="${last_segment%%:*}"
    if [ "${base_prefix}" != "${repo}" ]; then
      repo="${base_prefix}/${name_only}"
    else
      repo="${name_only}"
    fi
  fi

  printf '%s:%s' "${repo}" "${tag}"
}

is_placeholder_repo() {
  case "$1" in
    */your-org/*|*/your-user/*|*/example-org/*|your-org/*) return 0 ;;
    *) return 1 ;;
  esac
}

# 主源与备源可以互换，仓库类型按主机判断
registry_name() {
  case "$1" in
    ghcr.io/*) printf 'GHCR' ;;
    *) printf 'Forgejo' ;;
  esac
}

resolve_abs_path() {
  local target="$1"
  local dir base
  dir="$(dirname "${target}")"
  base="$(basename "${target}")"
  printf '%s/%s' "$(cd "${dir}" && pwd)" "${base}"
}

run_compose() {
  if docker compose version >/dev/null 2>&1; then
    (cd "${DEPLOY_DIR}" && OA_ENV_FILE="${ENV_FILE}" docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" "$@")
  elif command -v docker-compose >/dev/null 2>&1; then
    (cd "${DEPLOY_DIR}" && OA_ENV_FILE="${ENV_FILE}" docker-compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" "$@")
  else
    log_error "未找到 docker compose 或 docker-compose 命令"
    return 127
  fi
}

pull_with_timeout() {
  local image_ref="$1"
  local timeout_sec="$2"
  if command -v timeout >/dev/null 2>&1 && [ "${timeout_sec}" -gt 0 ] 2>/dev/null; then
    timeout "${timeout_sec}" docker pull "${image_ref}"
  else
    docker pull "${image_ref}"
  fi
}

probe_health_once() {
  local url="$1"
  local container_name="$2"
  local body=""

  if command -v curl >/dev/null 2>&1; then
    if body="$(curl -fsS --max-time 3 "${url}" 2>/dev/null)"; then
      case "${body}" in
        *'"ok":true'*|*'"ok": true'*) return 0 ;;
        *'"ok":false'*|*'"ok": false'*) return 1 ;;
        *) return 0 ;;
      esac
    fi
    return 1
  fi

  if command -v wget >/dev/null 2>&1; then
    if body="$(wget -qO- -T 3 "${url}" 2>/dev/null)"; then
      case "${body}" in
        *'"ok":true'*|*'"ok": true'*) return 0 ;;
        *'"ok":false'*|*'"ok": false'*) return 1 ;;
        *) return 0 ;;
      esac
    fi
    return 1
  fi

  # 既无 curl 也无 wget 时回退读取 Docker 内置健康检查状态
  local status
  status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${container_name}" 2>/dev/null || true)"
  [ "${status}" = "healthy" ]
}

wait_for_health() {
  local url="$1"
  local container_name="$2"
  local timeout_sec="$3"
  local elapsed=0
  local interval=2

  log_info "等待服务健康检查就绪：${url}（超时 ${timeout_sec}s）"
  while [ "${elapsed}" -lt "${timeout_sec}" ]; do
    if probe_health_once "${url}" "${container_name}"; then
      return 0
    fi
    sleep "${interval}"
    elapsed=$((elapsed + interval))
  done
  return 1
}

main() {
  parse_args "$@"

  if [ ! -d "${DEPLOY_DIR}" ]; then
    log_error "部署目录不存在：${DEPLOY_DIR}"
    exit 1
  fi
  DEPLOY_DIR="$(cd "${DEPLOY_DIR}" && pwd)"

  if [ -z "${ENV_FILE}" ]; then
    ENV_FILE="${DEPLOY_DIR}/.env"
  fi
  if [ -z "${COMPOSE_FILE}" ]; then
    COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.yml"
  fi

  if [ ! -f "${ENV_FILE}" ]; then
    log_error "未找到环境配置文件：${ENV_FILE}（请先从 .env.example 复制并配置 .env）"
    exit 1
  fi
  if [ ! -f "${COMPOSE_FILE}" ]; then
    log_error "未找到编排文件：${COMPOSE_FILE}"
    exit 1
  fi

  ENV_FILE="$(resolve_abs_path "${ENV_FILE}")"
  COMPOSE_FILE="$(resolve_abs_path "${COMPOSE_FILE}")"

  acquire_lock

  local env_image primary_repo fallback_repo env_tag host_port container_name pull_timeout health_timeout health_url
  env_image="$(read_env_value "${ENV_FILE}" "OA_IMAGE")"
  primary_repo="$(read_env_value "${ENV_FILE}" "OA_IMAGE_PRIMARY")"
  fallback_repo="$(read_env_value "${ENV_FILE}" "OA_IMAGE_FALLBACK")"
  env_tag="$(read_env_value "${ENV_FILE}" "OA_IMAGE_TAG")"
  host_port="$(read_env_value "${ENV_FILE}" "OA_HOST_PORT")"
  container_name="$(read_env_value "${ENV_FILE}" "OA_CONTAINER_NAME")"
  pull_timeout="$(read_env_value "${ENV_FILE}" "OA_PULL_TIMEOUT")"
  health_timeout="$(read_env_value "${ENV_FILE}" "OA_HEALTH_TIMEOUT")"
  health_url="$(read_env_value "${ENV_FILE}" "OA_HEALTH_URL")"

  local target_tag="${TAG_OVERRIDE:-${env_tag:-latest}}"
  host_port="${host_port:-3000}"
  container_name="${container_name:-oa-suite}"
  pull_timeout="${PULL_TIMEOUT_OVERRIDE:-${pull_timeout:-300}}"
  health_timeout="${HEALTH_TIMEOUT_OVERRIDE:-${health_timeout:-90}}"
  health_url="${health_url:-http://127.0.0.1:${host_port}/health}"

  # 按优先级构造候选镜像源列表
  local -a candidate_labels=()
  local -a candidate_refs=()

  if [ "${SOURCE_MODE}" = "auto" ] || [ "${SOURCE_MODE}" = "primary" ]; then
    if [ -n "${primary_repo}" ]; then
      if is_placeholder_repo "${primary_repo}" && [ "${DRY_RUN}" != "true" ]; then
        log_warn "跳过主源：OA_IMAGE_PRIMARY 仍为占位值 (${primary_repo})"
      else
        candidate_labels+=("primary ($(registry_name "${primary_repo}"))")
        candidate_refs+=("$(build_image_ref "${primary_repo}" "${target_tag}")")
      fi
    elif [ "${SOURCE_MODE}" = "primary" ]; then
      log_error "已指定 --source primary，但 ${ENV_FILE} 未配置 OA_IMAGE_PRIMARY"
      exit 1
    else
      log_info "OA_IMAGE_PRIMARY 未配置，将直接尝试备源"
    fi
  fi

  if [ "${SOURCE_MODE}" = "auto" ] || [ "${SOURCE_MODE}" = "fallback" ]; then
    if [ -n "${fallback_repo}" ]; then
      if is_placeholder_repo "${fallback_repo}" && [ "${DRY_RUN}" != "true" ]; then
        log_warn "跳过备源：OA_IMAGE_FALLBACK 仍为占位值 (${fallback_repo})"
      else
        candidate_labels+=("fallback ($(registry_name "${fallback_repo}"))")
        candidate_refs+=("$(build_image_ref "${fallback_repo}" "${target_tag}")")
      fi
    elif [ "${SOURCE_MODE}" = "fallback" ]; then
      log_error "已指定 --source fallback，但 ${ENV_FILE} 未配置 OA_IMAGE_FALLBACK"
      exit 1
    fi
  fi

  if [ "${#candidate_refs[@]}" -eq 0 ]; then
    log_error "未找到可用镜像源配置！请在 ${ENV_FILE} 中配置 OA_IMAGE_PRIMARY 和/或 OA_IMAGE_FALLBACK。"
    exit 1
  fi

  log_info "开始 OA 镜像更新检查（模式: ${SOURCE_MODE}，标签: ${target_tag}，容器: ${container_name}）"

  if [ "${DRY_RUN}" = "true" ]; then
    log_info "[DRY-RUN] 部署目录：${DEPLOY_DIR}"
    log_info "[DRY-RUN] 配置文件：${ENV_FILE}（当前 OA_IMAGE=${env_image:-<未设置>}）"
    log_info "[DRY-RUN] 编排文件：${COMPOSE_FILE}"
    log_info "[DRY-RUN] 健康检查：${health_url}（超时 ${health_timeout}s）"
    local i
    for ((i = 0; i < ${#candidate_refs[@]}; i++)); do
      log_info "[DRY-RUN] 候选源 #$((i + 1)) [${candidate_labels[$i]}]：docker pull ${candidate_refs[$i]}"
    done
    log_info "[DRY-RUN] 命中后对比新镜像 ID 与当前容器 ${container_name} 镜像 ID；若有变化则："
    log_info "[DRY-RUN]   1) docker tag <当前镜像ID> ${ROLLBACK_TAG}"
    log_info "[DRY-RUN]   2) 原地更新 ${ENV_FILE} 中 OA_IMAGE=<命中的镜像地址>"
    log_info "[DRY-RUN]   3) docker compose -f ${COMPOSE_FILE} --env-file ${ENV_FILE} up -d"
    log_info "[DRY-RUN]   4) 轮询 ${health_url}，失败时自动切回 ${ROLLBACK_TAG} 回滚"
    exit 0
  fi

  if ! command -v docker >/dev/null 2>&1; then
    log_error "未找到 docker 命令，请确认已在安装 Docker 的宿主机上运行。"
    exit 1
  fi

  # 1. 择优拉取（主源优先，失败自动回退备源）
  local selected_label=""
  local selected_image=""
  local i pull_out=""
  for ((i = 0; i < ${#candidate_refs[@]}; i++)); do
    local label="${candidate_labels[$i]}"
    local ref="${candidate_refs[$i]}"
    log_info "尝试从 ${label} 拉取镜像：${ref}"
    if pull_out="$(pull_with_timeout "${ref}" "${pull_timeout}" 2>&1)"; then
      selected_label="${label}"
      selected_image="${ref}"
      log_info "已从 ${label} 拉取成功：${ref}"
      break
    else
      local err_summary
      err_summary="$(printf '%s\n' "${pull_out}" | tail -n 3 | tr '\n' ' ' | sed 's/[[:space:]]\+/ /g')"
      log_warn "${label} 拉取失败 (${ref})：${err_summary}"
      if [ $((i + 1)) -lt "${#candidate_refs[@]}" ]; then
        log_info "自动回退尝试下一个镜像源..."
      fi
    fi
  done

  if [ -z "${selected_image}" ]; then
    log_error "所有候选镜像源均拉取失败，当前运行中的容器与 .env 未做任何改动。"
    exit 1
  fi

  # 2. 对比镜像 ID，无变化则直接跳过
  local new_image_id current_image_id current_status
  new_image_id="$(docker image inspect --format '{{.Id}}' "${selected_image}" 2>/dev/null || true)"
  if [ -z "${new_image_id}" ]; then
    log_error "无法获取拉取后镜像的 Image ID：${selected_image}"
    exit 1
  fi

  current_image_id="$(docker inspect --format '{{.Image}}' "${container_name}" 2>/dev/null || true)"
  current_status="$(docker inspect --format '{{.State.Status}}' "${container_name}" 2>/dev/null || true)"

  if [ -n "${current_image_id}" ] && [ "${new_image_id}" = "${current_image_id}" ] && [ "${current_status}" = "running" ] && [ "${FORCE_RECREATE}" != "true" ]; then
    log_info "已是最新版本，无需重启容器（来源: ${selected_label}，Image ID: ${new_image_id:0:19}）"
    exit 0
  fi

  if [ "${CHECK_ONLY}" = "true" ]; then
    log_info "检测到新版本镜像（--check-only 模式，未修改 .env 且未重启容器）"
    log_info "  当前容器镜像：${current_image_id:-<容器未运行>}（状态: ${current_status:-none}）"
    log_info "  可用最新镜像：${selected_image}（${new_image_id:0:19}，来源: ${selected_label}）"
    exit 0
  fi

  # 3. 记录回滚点（使用容器当前 Image ID，避免 docker pull 覆盖同名 :latest 标签导致回滚失效）
  local has_rollback="false"
  if [ -n "${current_image_id}" ]; then
    if docker tag "${current_image_id}" "${ROLLBACK_TAG}" >/dev/null 2>&1; then
      has_rollback="true"
      log_info "已记录回滚镜像标签：${ROLLBACK_TAG} -> ${current_image_id:0:19}"
    else
      log_warn "无法为旧镜像打回滚标签（${current_image_id:0:19}），将继续更新"
    fi
  fi

  # 4. 安全原地更新 .env 中的 OA_IMAGE
  log_info "更新 ${ENV_FILE}：OA_IMAGE=${selected_image}"
  update_env_var "${ENV_FILE}" "OA_IMAGE" "${selected_image}"

  # 5. 平滑重建容器并校验 /health
  log_info "执行容器重建：docker compose up -d"
  local update_ok="false"
  if run_compose up -d; then
    if wait_for_health "${health_url}" "${container_name}" "${health_timeout}"; then
      update_ok="true"
    fi
  else
    log_error "docker compose up -d 执行失败"
  fi

  if [ "${update_ok}" = "true" ]; then
    log_info "更新成功！服务健康检查通过（${health_url}），当前镜像：${selected_image}（${new_image_id:0:19}，来源：${selected_label}）"
    exit 0
  fi

  # 6. 更新异常：打印容器日志摘要并自动回滚
  log_error "新版本启动异常或健康检查超时（${health_timeout}s），最近容器日志摘要："
  docker logs --tail 40 "${container_name}" 2>&1 || true

  if [ "${has_rollback}" = "true" ]; then
    log_warn "开始自动回滚至上一可用镜像：${ROLLBACK_TAG}（原 .env OA_IMAGE=${env_image:-<空>}）"
    update_env_var "${ENV_FILE}" "OA_IMAGE" "${ROLLBACK_TAG}"
    if run_compose up -d && wait_for_health "${health_url}" "${container_name}" 60; then
      log_warn "自动回滚完成，旧版本服务已恢复健康（${ROLLBACK_TAG}）。修复新镜像后重新运行 update-oa.sh 即可恢复正常仓库源。"
    else
      log_error "自动回滚后健康检查仍未通过，请立即人工登录宿主机排查 docker logs ${container_name}！"
    fi
  else
    if [ -n "${env_image}" ]; then
      update_env_var "${ENV_FILE}" "OA_IMAGE" "${env_image}"
    fi
    log_error "更新前无运行中容器可回滚，已恢复 ${ENV_FILE} 原 OA_IMAGE 配置，请查看上方日志排查。"
  fi

  exit 1
}

main "$@"
