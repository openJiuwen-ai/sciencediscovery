#!/usr/bin/env bash
# ScienceDiscovery Windows 桌面端一键出包
#
# 快速上手：
#   cd <repo>
#   # 日常出包（指定仓库目录，推荐）
#   SD_REPO=E:\\package\\sd-0.4.0 bash scripts/package-sd-windows.sh
#   # 全链路默认目录（脚本所在仓库本身）
#   bash scripts/package-sd-windows.sh
#   # 从某个阶段续跑：code | data | sea | dist
#   SD_REPO=E:\\package\\sd-0.4.0 bash scripts/package-sd-windows.sh dist
#   CI 复用 dist：上游已准备后端、运行时和 Linux Runner SEA，无需 WSL
#   bash scripts/package-sd-windows.sh dist --force
#   # 挂独立进程（关终端/退 WorkBuddy 都照跑，日志落盘带 PKG_EXIT 终态）
#   SD_REPO=E:\\package\\sd-0.4.0 bash scripts/package-sd-windows.sh dist --detach
#   # 强制全量重来（忽略 stage 缓存）
#   bash scripts/package-sd-windows.sh --force
#
# 换新代码后直接用：git pull 后重跑即可，stage 按指纹自动判断该跳跳、该建建：
#   code  HEAD 变了 -> 自动重跑 install + build
#   data  uv.lock 没动 -> 跳过；动了才重建 venv/jw
#   sea   HEAD 变了但 runner 代码没变 -> SEA 增量检测 unchanged 秒过；
#         runner 代码真变了才重建（约 5-10 分钟）
#   dist  重跑出包（assemble + NSIS，约 40-50 分钟）
# 前提：1) git 工作树必须干净（脚本强制检查，出包要求可复现）；
#       2) 新机器/新目录首次先跑 bash scripts/package-sd-windows.sh check 预检环境。
# 产物固定在 <仓库>\<壳目录>\release\（application/，旧名 win_desktop/），版本号由其 package.json 决定。
#
# 阶段说明：
#   code  git 同步 -> pnpm install --frozen-lockfile -> pnpm build（全 workspace）
#   data  .sciencediscovery-data 三件套：sd-services venv / JiuwenSwarm / micromamba.exe
#   sea   Runner SEA（linux-x64 + arm64；仅 Linux 可构建，脚本自动走 WSL）
#   dist  shell 打包 -> payload 组装（含自检门）-> electron-builder NSIS 安装包
#
# 缓存与续跑：
#   每阶段完成会在 <repo>/.package-stamps/ 写 stamp；产物在且 stamp 未过期则跳过。
#   想强制重跑某阶段：删除对应 stamp 文件，或对该阶段用 --force。
#   全程输出同步 tee 到日志文件（开头会打印路径），中断后凭日志定位续跑阶段。
#
# 已知坑（脚本已内置处理，新增坑请补在这里）：
#   1. WorkBuddy 会话内的 node 有 safe-delete shim，**任何**超过 50 个文件的
#      批量删除都会被拦截并硬失败 —— 不只是 assemble/electron-builder。
#      `vite build` 每次清空 outDir 也算（Desktop renderer dist/assets 实测 88 个），
#      所以 code 阶段的 `pnpm build` 一样会挂。
#      脚本在开头统一 export CODEBUDDY_SAFE_DELETE_ENABLED=0，对本脚本启动的
#      每一个 pnpm 都生效（在普通终端跑也无副作用）。不逐条加前缀：那样每
#      新增一处 pnpm 调用都要记得加，漏一处就是一次 40 分钟后的硬失败。
#   2. assemble 要求所有 venv 同 Python 版本；sd-services 与 jw venv 都由 uv
#      按 .python-version=3.12 解析，天然一致。若你机器默认装了解释器冲突版本，
#      用 uv python pin 固定，别手动改 pyvenv.cfg。
#   3. SEA 只能在 Linux 构建（scripts/binary-release 硬检查）。脚本默认用
#      WSL 发行版 Ubuntu-22.04，WSL 内无 Node 时自动装用户级 Node 到 ~/opt。
#   4. jiuwenswarm.sh setup 需要访问 gitcode.com；fetch 脚本需要访问 GitHub。
#   5. 工作目录必须钉在仓库：以计划任务/无头方式运行且 cwd=C:\Windows\System32
#      时，jw 日志的相对路径解析到 System32\Logs 被 openjiuwen 校验拒绝、
#      assemble 的 A1 自检必挂 —— 脚本启动即 cd 到 REPO。
#   6. 中断（Ctrl-C/杀进程）会留下占用 payload 的孤儿 python/node 进程，重跑时
#      unlink .dll 报 EPERM —— dist 阶段开始前自动清理 ExecutablePath 落在本仓库
#      build 目录下的 python/node 残留进程。
#   7. WSL 出网可能整体中断（nodejs.org/npmmirror 都不可达）。SEA 的 Node 运行时
#      下载会 fetch failed —— 预检会提前警告；救援法：把任一旧 checkout 的
#      .tmp/runner-sea-build/.downloads/*.tar.xz 复制到本仓库同路径（文件名与
#      manifest 一致，SHA256 自动校验，即跳过下载）。
#   8. 仓库目录不能太深。Windows 文件路径上限 260 字符；dist 阶段 PyInstaller 要把
#      jw 包里最深的文件复制到 application\build\... 下，仓库目录超过 45 字符左右
#      （精确值由预检按实测数据算出）就会在跑完 40 分钟后以 FileNotFoundError 失败。
#      预检会提前拦截并提示；解法是把仓库放到短目录（如 D:\sdpkg）。
#      git 的 core.longpaths 对此无效（它只管 git 检出，不管 Python 写文件）。
#   9. 产物比源码旧 ≠ 产物缺失，这一条害死过两次发布。code 阶段的 stamp 只认 HEAD，
#      所以「HEAD 没变但 dist 是上一轮/另一个 checkout 留下的」会静默复用：
#      2026-12-08 出的包里设置页没有「检查更新」按钮（apps/desktop/dist 停在
#      12-05），2026-12-09 的包里自定义模型测试连接返回 "Not found"
#      （services/api/dist 同样停在 12-05，缺 /api/providers/test-connection）。
#      两次 build 都退出 0、安装包照出，只是内容是旧的。
#      scripts/check-artifact-freshness.mjs 专管这件事：code 的短路面命中时先查，
#      陈旧就作废 stamp 重建；dist 阶段再查一次，陈旧就直接失败（确认要出当前
#      内容时显式加 --allow-stale）。注意 tsc 是增量的，重建后 mtime 可能还是旧
#      的（输入未变它不重写文件），所以用 --signature 判断是否真的需要再重建，
#      否则会每轮都全量重建一次却什么也改变不了。签名记录「哪些包因何陈旧」
#      和两侧的时间戳：没重写任何文件的重建得到同一个签名，而换入更旧的产物
#      会得到不同的签名。
#      还有一个重建修不好的死角：tsc 从不删产物。rebase 带入上游删源的重构后，
#      旧的 dist/<name>.js 留在原地；code 阶段容忍它（warn 后照样盖章），dist
#      阶段却按新鲜度门禁 die，按提示「先跑 code 重建」也清不掉。所以 code 阶段
#      在 build 之前先跑一次 --prune-orphans，把门禁自己会点名的孤儿删掉。
#
# 版本号备忘：产物名 = artifactName 模板（electron-builder.yml），其中 ${version} 直接
# 展开 application/package.json 的 version（含 rc 连字符形式，如 0.5.0-rc1）。
# 改版本号只需改 package.json 这一个文件。
#
# 产物：<壳目录>/release/ScienceDiscovery-<version>-win-x64-setup.exe
set -euo pipefail

# 坑 1：WorkBuddy 会话内的 node 带 safe-delete shim，单轮超过 50 个文件的批量
# 删除会被拦截并硬失败。pnpm install 在已有 node_modules 上会清理并重新链接
# 依赖（一次依赖变更就可能删掉 node_modules/.pnpm 下大批目录），vite build
# 每次清空 outDir 也算，assemble 与 electron-builder 更是。统一在这里关闭，
# 对本脚本启动的所有子进程生效；在普通终端里这个变量没有作用。
export CODEBUDDY_SAFE_DELETE_ENABLED=0

# --------------------------------------------------------------------------
# 配置
# 脚本位于 <repo>/scripts/，默认对所在仓库出包；SD_REPO 可指向任意 checkout。
REPO="${SD_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_WIN="$(cygpath -w "$REPO" 2>/dev/null || echo "$REPO")"
# 壳目录双名兼容：上游 main 仍是 win_desktop/，mac 分支已重命名为 application/
# （平台中立化，见该分支 rename commit）。探测式取用——两边 main 都能跑，
# 未来 rebase 该行不会与上游冲突。
WIN_DESKTOP="$REPO/application"
if [ ! -d "$WIN_DESKTOP" ]; then
  WIN_DESKTOP="$REPO/win_desktop"
fi
DATA="$REPO/.sciencediscovery-data"
STAMPS="$REPO/.package-stamps"
WSL_DISTRO="${SD_WSL_DISTRO:-Ubuntu-22.04}"
WSL_NODE_VER="${SD_WSL_NODE_VER:-v22.22.2}"
FORCE=0

log()  { printf '\033[1;32m[pkg]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[pkg]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[pkg]\033[0m %s\n' "$*" >&2; exit 1; }

need_cmd() { command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"; }

# --------------------------------------------------------------------------
# 参数解析：./package.sh [code|data|sea|dist|check|all] [--force] [--detach] [--allow-stale]
STAGES=(code data sea dist)
START_AT="code"
DETACH=0
ALLOW_STALE=0
if [[ $# -ge 1 && ! "$1" =~ ^-- ]]; then
  case "$1" in
    check|all) START_AT="$1" ;;
    code|data|sea|dist) START_AT="$1" ;;
    *) die "未知阶段: $1（可用: code|data|sea|dist|check|all）" ;;
  esac
  shift || true
fi
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --detach) DETACH=1 ;;
    --allow-stale) ALLOW_STALE=1 ;;
  esac
done

SD_PACKAGE_BACKEND="${SD_PACKAGE_BACKEND:-hyperbot}"
case "$SD_PACKAGE_BACKEND" in
  jiuwenswarm|hyperbot) export SD_PACKAGE_BACKEND ;;
  *) die "SD_PACKAGE_BACKEND must be jiuwenswarm or hyperbot" ;;
esac

# stamp 工具：stage_done <stage> <fingerprint>
stage_done() {
  local stage="$1" fp="$2" f="$STAMPS/$1"
  [[ $FORCE -eq 1 ]] && return 1
  [[ -f "$f" ]] && [[ "$(cat "$f" 2>/dev/null)" == "$fp" ]]
}
mark_done() { mkdir -p "$STAMPS"; echo "$2" > "$STAMPS/$1"; log "阶段 $1 完成（指纹 $2）"; }

head_fp() { git -C "$REPO" rev-parse HEAD; }
data_fp() {
  # uv.lock + micromamba manifest + jiuwenswarm 脚本与补丁树（升 tag/改 patch 必须重建）
  cat "$REPO/uv.lock" "$REPO/services/runner/src/micromamba-releases.json" \
      "$REPO/scripts/jiuwenswarm.sh" 2>/dev/null \
    | cat - <(find "$REPO/jiuwen_swarm/patches" -type f 2>/dev/null | sort | xargs -r sha256sum 2>/dev/null) \
    | sha256sum | cut -c1-16
}

# --------------------------------------------------------------------------
# check —— 环境预检（只读；不要求干净工作树）
do_check() {
  log "== 环境预检 =="
  local ok=1
  pass() { printf '  [OK]   %-16s %s\n' "$1" "$2"; }
  bad()  { printf '  [FAIL] %-16s %s\n' "$1" "$2"; ok=0; }
  # actual >= min 的版本比较（GNU sort -V，Git Bash 自带）
  ver_ok() { [[ -n "$1" && -n "$2" ]] && printf '%s\n%s\n' "$2" "$1" | sort -V -C 2>/dev/null; }

  need_cmd git
  pass "git" "$(git --version 2>/dev/null)"

  need_cmd node
  local nv; nv=$(node --version 2>/dev/null | tr -d 'v')
  ver_ok "$nv" "22.19" && pass "node >= 22.19" "v$nv" || bad "node >= 22.19" "实测 v${nv:-none}"

  need_cmd pnpm
  local pv; pv=$(pnpm --version 2>/dev/null)
  ver_ok "$pv" "11" && pass "pnpm >= 11" "$pv" || bad "pnpm >= 11" "实测 ${pv:-none}"

  need_cmd uv
  local uvv; uvv=$(uv --version 2>/dev/null | awk '{print $2}')
  ver_ok "$uvv" "0.9" && pass "uv >= 0.9" "$uvv" || bad "uv >= 0.9" "实测 ${uvv:-none}"

  # 合并视图读取（system -> global -> local 继承）；只查 --global 会把
  # system 层已开启的机器误判为未开启
  if [[ "$(git -C "$REPO" config core.longpaths 2>/dev/null || true)" == "true" ]]; then
    pass "core.longpaths" "true（仅管 git 检出；Python/PyInstaller 写文件不受它保护，见下一项）"
  else
    bad "core.longpaths" "未开启（git config --global core.longpaths true）"
  fi

  # 构建期路径长度：Windows 对文件路径有 260 字符上限（可用 259）。dist 阶段
  # PyInstaller 要把 jw 包里最深的文件复制到
  #   <仓库>\application\build\resources\backend\jw\frozen\sd-jw\sd-jw\<包内相对路径>
  # 包内相对路径实测最长 155 字符，前缀 57 字符，所以仓库目录超过 45 字符必然失败
  # （报 FileNotFoundError，但源文件其实存在）。失败发生在 dist 阶段——跑完 40 分钟
  # 才暴露，且 PyInstaller 的真实报错会被 jw 的日志挤出截断窗口（见 assemble
  # 5.5）。这里提前到预检，5 秒内给出明确提示。
  # 注意：git 的 core.longpaths 对这一步无效，PyInstaller 走的是 Python 的 open()。
  # 上限不在这里写死：由 application/scripts/lib/freeze-build-guards.mjs 用实测的
  # 前缀与最深相对路径算出（jw 包变深时只改那一处），测试也钉住了这几个数字。
  # 模块路径必须走 file:// URL：Windows 上 Node 的 ESM 解析器会把 "D:/..." 开头的
  # "D:" 当成 URL scheme 而拒绝（ERR_UNSUPPORTED_ESM_URL_SCHEME，assemble 5.5 同一个坑）。
  # 读不到就按硬失败处理，不回退到任何写死的数字——回退会让上限与模块脱钩。
  # 例外：Windows 长路径支持已开启时（注册表 LongPathsEnabled=1）Python 不受 260
  # 限制，此时只提示不拦截。
  local repo_len="${#REPO_WIN}" repo_max long_paths=0
  if ! repo_max="$(node --input-type=module -e "
      import { pathToFileURL } from 'node:url';
      const { maxCheckoutRootLength } = await import(pathToFileURL(process.argv[1]).href);
      process.stdout.write(String(maxCheckoutRootLength()));
    " -- "$(cygpath -m "$REPO")/application/scripts/lib/freeze-build-guards.mjs" 2>/dev/null)"; then
    bad "仓库路径长度" "无法从 $(cygpath -m "$REPO")/application/scripts/lib/freeze-build-guards.mjs 读取上限（需要 Node >= 18 且该文件存在），不能判断仓库目录是否过深"
    repo_max=""
  fi
  if command -v reg.exe >/dev/null 2>&1; then
    local reg_out
    reg_out=$(reg.exe query "HKLM\SYSTEM\CurrentControlSet\Control\FileSystem" //v LongPathsEnabled 2>/dev/null | tr -d '\r' | grep -i "LongPathsEnabled" || true)
    [[ "$reg_out" =~ 0x1 ]] && long_paths=1
  fi
  if [[ -z "$repo_max" ]]; then
    :  # 已按硬失败记录，上面已输出 [FAIL]
  elif (( repo_len <= repo_max )); then
    pass "仓库路径长度" "${repo_len} 字符（上限 ${repo_max}，当前余量 $((repo_max - repo_len))）"
  elif (( long_paths )); then
    pass "仓库路径长度" "${repo_len} 字符，超过常规上限 ${repo_max}，但系统已开启长路径支持"
  else
    bad "仓库路径长度" "${repo_len} 字符，超过上限 ${repo_max} —— dist 阶段 PyInstaller 复制文件会失败。请把仓库放到更短的目录（如 D:\\sdpkg），或开启 Windows 长路径支持（注册表 LongPathsEnabled=1）后重试"
  fi
  # dist 仅消费已构建的 Runner SEA，application 的 dist 命令会检查它们。
  if [[ "$START_AT" != "dist" ]]; then
    if command -v wsl.exe >/dev/null 2>&1 && wsl.exe -l -q 2>/dev/null | tr -d '\0' | grep -qix "$WSL_DISTRO"; then
      pass "WSL" "$WSL_DISTRO 已安装"
      if wsl.exe -d "$WSL_DISTRO" -- bash -lc 'export PATH="$HOME/opt/node-'"$WSL_NODE_VER"'-linux-x64/bin:$PATH"; command -v node >/dev/null' 2>/dev/null; then
        pass "WSL node" "$WSL_NODE_VER 就绪"
      else
        warn "  [WARN] WSL 内无 Node $WSL_NODE_VER —— sea 阶段会自动安装（用户级 ~/opt），或先自行安装"
      fi
    else
      warn "  [WARN] 未找到 WSL 发行版 $WSL_DISTRO —— sea 阶段将失败（SEA 只能在 Linux 构建）"
      ok=0
    fi
  fi
  # 网络
  for host in github.com gitcode.com; do
    code=$(curl -sI --max-time 8 "https://$host" -o /dev/null -w "%{http_code}" 2>/dev/null || echo 000)
    [[ "$code" == "200" ]] && pass "网络:$host" "200" || { warn "  [WARN] $host 不可达（HTTP $code）"; }
  done
  # 关键路径
  [[ -f "$REPO/package.json" ]] || die "仓库路径无效: $REPO"
  pass "仓库" "$REPO"
  [[ $ok -eq 1 ]] && log "预检通过" || die "预检存在硬失败项，见上方 [FAIL]"
}

# --------------------------------------------------------------------------
# gate_artifact_freshness —— 产物比源码旧就返回 1，并打印两侧的时间戳
#
# 与 `ensure-workspace-dist.mjs` 分工：那个只处理 dist **缺失**，这个处理
# dist **过期**。后者安静得多 —— build 退出 0、安装包照出，只是装的是上一个
# 版本的行为。2026-12-08/09 一个发布周期内踩了三次，两次进了用户手里：
#
#   - apps/desktop/dist 停在 12-05，而 W42（12-07）的「检查更新」按钮根本没进包。
#     设置页那一行退回「当前环境不支持」的兜底提示，看起来像 shell 的 bug；
#   - services/api/dist 同样是 12-05，/api/providers/test-connection（0e39bf4db）
#     不存在，自定义模型「测试连接」只拿到兜底 404，界面上是 "Not found"。
#
# 两次都是 code 阶段的 stamp 短路跳过了 pnpm build，复用了上一轮的
# build/resources/。判定规则、为什么用 mtime 而不是 hash、为什么只统计编译器
# 产物，全部写在 scripts/check-artifact-freshness.mjs 的文件头里。
#
# `--signature` 是这套判断能收敛的关键。tsc 是增量的：产物已经比源码新时它
# 不重写文件，mtime 原地不动。所以「有陈旧产物」这个布尔值在 rebuild 之后
# 可能依然是真，那样每轮都会重建一次。签名记「哪些包因为什么原因陈旧」以及
# 两侧的时间戳，没重写任何文件的 rebuild 前后相同 —— 该跳过；换入更旧的
# 产物则时间戳变了 —— 该重建。
artifact_signature() {
  local checker="$REPO/scripts/check-artifact-freshness.mjs"
  [[ -f "$checker" ]] || { echo "no-checker"; return 0; }
  node "$checker" --root "$REPO" --signature 2>/dev/null || true
}

# 返回 0 = 干净，1 = 有陈旧产物（报告已打到 stderr），2 = 检查本身没能运行。
# 后者不能当成「陈旧」：检查读不了的文件，重建也修不好，照「陈旧」处理只会在
# 每一轮里重建、失败、再重建。
gate_artifact_freshness() {
  local checker="$REPO/scripts/check-artifact-freshness.mjs"
  if [[ ! -f "$checker" ]]; then
    # SD_REPO 指向任意 checkout 是支持的用法，老 checkout 里没有这个检查
    # 不应该让出包失败。
    warn "产物新鲜度: 跳过（$checker 不存在，该 checkout 还没有这个检查）"
    return 0
  fi
  local out rc=0
  # 退出码在 `||` 右侧取：`if ...; fi` 之后再读 $? 得到的是整个 if 的状态（0），
  # 检查的退出码已经丢了。
  out="$(node "$checker" --root "$REPO" 2>&1)" || rc=$?
  if [[ $rc -eq 0 ]]; then
    log "产物新鲜度: OK（各 dist 均不早于 src）"
    return 0
  fi
  printf '%s\n' "$out" >&2
  return "$rc"
}

# 清理「源已不存在的产物」（孤儿）。只删门禁自己会点名的那一类文件，所以不会
# 误伤有源产物；删除失败（rc=2）必须 die——那不是重建能修的问题，照「陈旧」处理
# 只会让每一轮都卡在同一个地方。老 checkout 没有这个参数时静默跳过。
prune_orphaned_output() {
  local checker="$REPO/scripts/check-artifact-freshness.mjs"
  [[ -f "$checker" ]] || return 0
  local out rc=0
  out="$(node "$checker" --root "$REPO" --prune-orphans 2>&1)" || rc=$?
  if [[ $rc -eq 2 ]]; then
    printf '%s\n' "$out" >&2
    die "孤儿产物清理没能完成（见上）。有文件删不掉时手工删除后重跑。"
  fi
  # `|| true`: a run with nothing to remove is the common case, and grep
  # exiting 1 on "no match" must not abort the script under set -e/pipefail.
  printf '%s\n' "$out" | grep -E '^check-artifact-freshness: removed ' | while IFS= read -r line; do
    log "产物清理: ${line#check-artifact-freshness: removed }（源已不存在，tsc 不会删）"
  done || true
}

# --------------------------------------------------------------------------
# code —— 同步代码并全量构建
do_code() {
  local fp; fp="$(head_fp)"
  # 硬产物必须先复核（与 data/sea/dist 一致）：stamp 命中但产物被删时不能跳过
  for f in services/api/dist/server.js services/runner/dist/server.js \
           apps/desktop/dist/index.html \
           packages/executor/dist/runner-bundle.js; do
    [[ -e "$REPO/$f" ]] || { warn "构建产物缺失: $f（code stamp 作废，重建）"; rm -f "$STAMPS/code"; break; }
  done
  if stage_done code "$fp"; then
    # stamp 只认 HEAD，不认产物内容。HEAD 相同、dist 却被上一轮或另一个
    # checkout 留下来（或手工 cp 过）时，短路面会跳过 build 直接出包 —— 这正是
    # 上面那两次「产物陈旧进用户手里」的入口。
    if gate_artifact_freshness; then
      log "== code: 跳过（HEAD $fp 已构建） =="; return 0
    elif [[ $? -eq 2 ]]; then
      die "产物新鲜度检查没能运行（见上）。检查读不了的文件，重建也修不好。"
    fi
    local sig_now sig_built
    sig_now="$(artifact_signature)"
    sig_built="$(cat "$STAMPS/code-freshness" 2>/dev/null || echo none)"
    if [[ -n "$sig_now" && "$sig_now" == "$sig_built" ]]; then
      # 上一轮已经为同一个陈旧形态重建过，tsc 判定输入未变、没重写产物。
      # 再重建一次得到的是同样的树，只会白白多花 2-4 分钟。
      warn "code stamp 保留：产物陈旧形态与上次构建后一致（$sig_now），tsc 判定输入未变。"
      warn "  若怀疑产物内容有问题，删掉 $STAMPS/code 和 $STAMPS/code-freshness 后重跑，或直接 --force。"
      log "== code: 跳过（HEAD $fp 已构建，产物陈旧形态未变） =="; return 0
    fi
    warn "code stamp 作废：产物比源码旧（时间戳见上），本轮重新 install + build"
    rm -f "$STAMPS/code"
  fi
  log "== code: git 同步 =="
  git -C "$REPO" fetch origin
  local st; st="$(git -C "$REPO" status -sb | head -1)"
  if [[ "$st" == *"ahead"* ]]; then die "本地领先 origin，请先推送或确认: $st"; fi
  if [[ "$st" == *"behind"* ]]; then
    if [[ -n "$(git -C "$REPO" status --porcelain)" ]]; then die "工作树有未提交改动且落后 upstream，请先处理"; fi
    # 拉取当前分支自己的 upstream（对 SD_REPO 指向的任意 checkout 出包，不能写死 main）
    git -C "$REPO" pull --ff-only || die "git pull --ff-only 失败（分支有自有提交无法快进？）"
    fp="$(head_fp)"; log "已快进至 $fp"
  fi
  [[ -n "$(git -C "$REPO" status --porcelain)" ]] && die "工作树有未提交改动，出包要求干净工作树"

  log "== code: pnpm install（根仓库） =="
  pnpm -C "$REPO" install --frozen-lockfile
  # 清掉「源已不存在的产物」再构建。tsc 是增量的且从不删文件：rebase 带入上游
  # 删源的重构后，旧的 dist/<name>.js 留在原地，重建多少次都清不掉——code 阶段
  # 会容忍它（warn 后照样盖章），dist 阶段却按新鲜度门禁直接 die，出包卡死在
  # 一个「按提示重建也修不好」的死循环里（2026-12-24 实测：services/api 的
  # agent-watches.js/.d.ts）。清理范围严格等于门禁会点名的孤儿，不会碰有源产物。
  prune_orphaned_output
  log "== code: pnpm build（全 workspace，约 2-4 分钟） =="
  # 坑 1 的完整形态：shim 拦的不只是 assemble 的批量删除。vite build 每次都会
  # 清空 outDir（Desktop renderer dist/assets 实测 88 个文件），超过每轮 50 个的额度就
  # SAFE_DELETE_BULK_CONFIRM_REQUIRED 硬失败。之前的几次出包没撞上，是因为
  # dist/assets 恰好没到 50 —— 于是这条路径一直没被测到，直到 0.4.2。
  # 开关在脚本开头统一 export，这里不需要再逐条加前缀。
  pnpm -C "$REPO" build
  # 构建后同样复核产物（pnpm build rc=0 但产物空时不能让 stamp 盖章）
  for f in services/api/dist/server.js services/runner/dist/server.js \
           apps/desktop/dist/index.html \
           packages/executor/dist/runner-bundle.js; do
    [[ -e "$REPO/$f" ]] || die "构建产物缺失: $f（pnpm build 退出 0 但未产出）"
  done
  # 记下这一轮 build 之后的陈旧形态。tsc 增量的前提下，某些包的 mtime 可能
  # 依旧早于 src（它认为输入没变、没重写）；下次进来看到同一个签名就不再重建。
  mkdir -p "$STAMPS"
  artifact_signature > "$STAMPS/code-freshness"
  if ! gate_artifact_freshness; then
    warn "构建后仍有产物比源码旧（见上）。tsc 增量的正常结果：这些包的输入未变、"
    warn "产物内容是最新的，只是 mtime 没刷新。之后若这些包的内容确实变了，"
    warn "重跑即可自动重建（签名会变）；强制刷新 mtime 用 --force。"
  fi
  mark_done code "$fp"
}

# --------------------------------------------------------------------------
# sd-services 冻结构建工具（PyInstaller）
# assemble §5.5b 从 STAGED sd-services venv 跑 `python -m PyInstaller`，但 root
# 是 virtual workspace（无 [project]），uv.lock 里没有 PyInstaller。而且
# `uv sync --locked` 会把 lock 之外的包卸掉。CI 不跑 data 阶段：它用自己的
# "Provision the shared Python environment"（仅 uv sync --locked --extra
# candidates）准备 venv，然后直接 `package-sd-windows.sh dist --force` ——
# 于是 staged venv 里没有 PyInstaller（run 48086815508）。
# 所以 dist 阶段自己在 assemble 之前再确认一次；import 探测在前，已装则不重装。
# 版本与 do_data / mac 侧 build-mac-from-scratch.sh 的 pin 一致。
ensure_services_pyinstaller() {
  local py="$DATA/envs/sd-services/Scripts/python.exe"
  [[ -f "$py" ]] || die "sd-services venv 缺失: $py（先跑 data 阶段，或确认 CI 已 provision 共享 Python 环境）"
  if "$py" -c "import PyInstaller" >/dev/null 2>&1; then
    log "== sd-services: PyInstaller 已在 venv =="
    return 0
  fi
  log "== sd-services: 安装冻结构建工具（pyinstaller==6.20.0, pyinstaller-hooks-contrib==2026.4） =="
  uv pip install --python "$(cygpath -w "$DATA/envs/sd-services")" \
    "pyinstaller==6.20.0" "pyinstaller-hooks-contrib==2026.4" \
    || die "sd-services PyInstaller 安装失败"
  "$py" -c "import PyInstaller" >/dev/null 2>&1 \
    || die "sd-services venv 安装后仍无法 import PyInstaller"
}

# Windows AppContainer 启动器（issue #1690，设计决策 D6）。安装包必须携带
# sdbox.exe，否则随包 Runner 无法提供沙箱执行。它是编译产物（已 gitignore），
# 不入库：每次出包前由 native/sdbox/sdbox.c 现场编译（单文件、数秒）。
# 编译器：任意 x86_64-windows-gnu C 编译器，build-sdbox.mjs 默认找 zig
# （ZIG 环境变量或 PATH 上的 zig），不需要 Visual Studio。CI 的 windows-desktop
# job 先安装固定版本的 zig 再调用本脚本。
# 没有 sdbox.c（旧分支/裁剪过的树）时跳过并说明；有源码但编不出来则中止：
# 一个"声称支持 AppContainer 却没有启动器"的安装包不能发出去。
ensure_sdbox() {
  local src="$REPO/native/sdbox/sdbox.c"
  if [[ ! -f "$src" ]]; then
    warn "  [WARN] 未找到 $src —— 本次安装包不带 AppContainer 启动器"
    return 1
  fi
  log "== dist: 编译 AppContainer 启动器 sdbox.exe =="
  node "$REPO/scripts/build-sdbox.mjs" || die "sdbox.exe 编译失败：需要 zig（https://ziglang.org/download/）或设 ZIG 指向 zig 可执行文件"
  [[ -f "$REPO/native/sdbox/sdbox.exe" ]] || die "build-sdbox.mjs 未生成 native/sdbox/sdbox.exe"
  # 探针自检：证明这次编出来的二进制在构建机上真能起 AppContainer 进程。
  # 只打印结果不据此中止——构建机可能禁止 AppContainer（如沙箱化的 CI 容器），
  # 那属于运行环境限制，不是二进制损坏；runner 启动时会再做同一探针并如实回退。
  node "$REPO/native/sdbox/escape-check.mjs" || warn "  [WARN] sdbox escape-check 未全过（见上方输出）；安装包仍会携带该二进制，Runner 启动时会复核能力"
  return 0
}

# --------------------------------------------------------------------------
# data —— 全新数据目录三件套
do_data() {
  local fp; fp="$(data_fp)-$SD_PACKAGE_BACKEND"
  local swarm_ready=1
  if [[ "$SD_PACKAGE_BACKEND" == jiuwenswarm ]] && [[ ! -f "$DATA/jiuwenswarm/src/.venv/pyvenv.cfg" \
      || ! -f "$DATA/jiuwenswarm/src/.sciencediscovery-patches.json" ]]; then
    swarm_ready=0
  fi
  if stage_done data "$fp" && [[ "$swarm_ready" -eq 1 && -f "$DATA/envs/sd-services/pyvenv.cfg" \
      && -f "$DATA/scientific-envs/bin/micromamba.exe" ]] \
      && "$DATA/envs/sd-services/Scripts/python.exe" -c "import PyInstaller" >/dev/null 2>&1; then
    log "== data: 跳过（产物齐全） =="; return 0
  fi
  log "== data: sd-services venv（uv sync --locked --extra candidates，Python 按 .python-version=3.12） =="
  mkdir -p "$DATA/envs"
  # --extra candidates 必须与 scripts/start-stack.mjs 对齐：evolve 侧车的候选程序
  # 运行时（numpy/pandas/scipy/scikit-learn）；packaged 模式不会再 sync venv，缺了
  # 安装包内的演进功能整块不可用
  UV_PROJECT_ENVIRONMENT="$(cygpath -w "$DATA/envs/sd-services")" \
    uv sync --project "$REPO" --locked --extra candidates
  # [W39] assemble §5.5b 的冻结构建从 STAGED services venv 跑 `python -m
  # PyInstaller`（build contract 同 jw 侧），但 root 是 virtual workspace
  # （无 [project]），uv.lock 里根本没有 PyInstaller——`uv sync --locked` 不会装
  # 它。r22 fresh tree 首踩：assemble 死在 "No module named PyInstaller"
  # （pre-r22 的旧 data 目录 venv 是 SIZEOPT 拆分前手工装过才碰巧能跑）。
  # 与 08017bca（jw 侧同构修复）对齐：sync 之后显式装这一件构建工具。
  # 版本对齐 jw 侧 uv.lock 的 pin（6.20.0 + 2026.4），assemble 对 services
  # venv 无 lock 预检，但保持同版本可避免 jw/services 两侧 PyInstaller
  # 行为漂移；无版本 pin 的话新 release 会改变冻出产物的字节布局。
  ensure_services_pyinstaller

  if [[ "$SD_PACKAGE_BACKEND" == jiuwenswarm ]]; then
    log "== data: JiuwenSwarm（clone pinned tag + venv + patches，约 5 分钟） =="
    bash "$REPO/scripts/jiuwenswarm.sh" setup
  fi

  log "== data: micromamba.exe（固定版本 + SHA256 校验） =="
  # [W39] 网络重试 6 连败是常见现场（ECONNRESET/timeout）；output 已在且
  # sha256 与 manifest 一致时跳过下载（fetch 脚本的 --source 同样走 sha
  # 校验，此处直接以已验证件为准）。sha 不匹配则照常重新下载。
  local mm_out mm_want mm_have
  mm_out="$DATA/scientific-envs/bin/micromamba.exe"
  # require() 里不能用 MSYS 的 /d/... POSIX 路径（Windows node 解析不了，
  # 2>/dev/null 吞错后 mm_want 为空 → 静默退回下载分支）；cygpath -m 给
  # D:/... 正斜杠形态，JS 字符串与 require 都吃得下。
  local mm_repo_m; mm_repo_m="$(cygpath -m "$REPO")"
  mm_want="$(node -e "const m=require('$mm_repo_m/services/runner/src/micromamba-releases.json'); process.stdout.write((m.win32Releases&&m.win32Releases.x64&&m.win32Releases.x64.sha256)||'')" 2>/dev/null || true)"
  mm_have=""
  [[ -f "$mm_out" ]] && mm_have="$(sha256sum "$mm_out" | awk '{print $1}')"
  if [[ -n "$mm_want" && "$mm_have" == "$mm_want" ]]; then
    log "== data: micromamba.exe 已在且 sha256 匹配（$mm_want 前 16 ${mm_want:0:16}）——跳过下载 =="
  else
    node "$REPO/scripts/fetch-managed-micromamba.mjs" \
      --arch x86_64 --platform win32 \
      --output "$(cygpath -w "$DATA/scientific-envs/bin/micromamba.exe")"
  fi

  if [[ "$SD_PACKAGE_BACKEND" == jiuwenswarm ]]; then
    # 一致性自检（assemble 的硬要求：venv 同版本）
    local v1 v2
    v1=$(grep version_info "$DATA/envs/sd-services/pyvenv.cfg" | awk '{print $3}')
    v2=$(grep version_info "$DATA/jiuwenswarm/src/.venv/pyvenv.cfg" | awk '{print $3}')
    [[ "$v1" == "$v2" ]] || die "venv Python 版本不一致: sd-services=$v1 jw=$v2"
    [[ -f "$DATA/jiuwenswarm/src/.sciencediscovery-patches.json" ]] || die "jw patches 回执缺失"
  fi
  mark_done data "$fp"
}

# --------------------------------------------------------------------------
# sea —— Runner SEA（WSL / Linux 内构建，产物写回 Windows 树）
do_sea() {
  local fp; fp="$(head_fp)"
  local x64="$REPO/services/runner/dist/sea/linux-x64/sciencediscovery-runner"
  local a64="$REPO/services/runner/dist/sea/linux-arm64/sciencediscovery-runner"
  if stage_done sea "$fp" && [[ -f "$x64" && -f "$a64" ]]; then
    log "== sea: 跳过（HEAD $fp 已有 SEA） =="; return 0
  fi
  command -v wsl.exe >/dev/null 2>&1 || die "无 WSL，SEA 只能在 Linux 构建"
  # Windows/GitBash 路径 -> WSL 路径（/e/... -> /mnt/e/...）。
  # 不能经 wsl.exe 传 Windows 路径：反斜杠会被参数解析层当转义符吃掉。
  local wsl_repo; wsl_repo=$(cygpath -u "$REPO" | sed 's|^/\([a-zA-Z]\)/|/mnt/\L\1/|')
  [[ -n "$wsl_repo" ]] || die "WSL 路径转换失败: $REPO"

  # WSL 出网预检：断了会挂在 Node 运行时下载（fetch failed）
  if ! wsl.exe -d "$WSL_DISTRO" -- bash -lc \
      'curl -sI --max-time 8 https://nodejs.org/dist/ -o /dev/null -w "%{http_code}"' 2>/dev/null \
      | tr -d '\0' | grep -q "200"; then
    warn "WSL 出网检测失败（nodejs.org 不可达）。SEA 下载 Node 运行时会 fetch failed；"
    warn "可先把任一旧构建的 .tmp/runner-sea-build/.downloads/*.tar.xz 复制到本仓库同路径（缓存命中即跳过下载）"
  fi

  # WSL 内 Node：优先已有，缺失则自动装用户级
  local nrc='export PATH="$HOME/opt/node-'"$WSL_NODE_VER"'-linux-x64/bin:$PATH"'
  if ! wsl.exe -d "$WSL_DISTRO" -- bash -lc "$nrc; command -v node >/dev/null"; then
    log "== sea: WSL 内安装用户级 Node $WSL_NODE_VER =="
    # 与 micromamba 下载对齐：钉版本 + SHASUMS256 校验后再解包，防劫持。
    # 落盘文件名必须与 SHASUMS256 清单里的名字一致，否则 sha256sum -c 按清单
    # 找文件必然 FAILED
    local nf="node-${WSL_NODE_VER}-linux-x64.tar.xz"
    wsl.exe -d "$WSL_DISTRO" -- bash -lc \
      'set -e
       mkdir -p ~/opt && cd /tmp
       curl -fsSL "https://nodejs.org/dist/'"$WSL_NODE_VER"'/'"$nf"'" -o "'"$nf"'"
       curl -fsSL "https://nodejs.org/dist/'"$WSL_NODE_VER"'/SHASUMS256.txt" -o SHASUMS256.txt
       grep " '"$nf"'$" SHASUMS256.txt | sha256sum -c -
       tar -xJf "'"$nf"'" -C ~/opt
       rm -f "'"$nf"'" SHASUMS256.txt' \
      || die "WSL Node 安装失败（网络或 SHA256 校验不通过），可手动装到 ~/opt 后重试"
  fi

  log "== sea: 构建 Runner SEA（linux-x64 + linux-arm64，约 5-10 分钟） =="
  wsl.exe -d "$WSL_DISTRO" -- bash -lc \
    "$nrc; cd '$wsl_repo' && node scripts/binary-release/build-runner.mjs" \
    || die "SEA 构建失败"

  [[ -f "$x64" && -f "$a64" ]] || die "SEA 产物缺失（应写回 $REPO/services/runner/dist/sea/）"
  mark_done sea "$fp"
}

# --------------------------------------------------------------------------
# dist 前置：清理占用 payload 的孤儿进程（中断/手停会留下 python/node 残留，
# 重跑 assemble 时 unlink .dll 报 EPERM）。只杀 ExecutablePath 落在本仓库
# build 目录下的进程，不碰用户其他工作。
clean_orphans() {
  command -v powershell.exe >/dev/null 2>&1 || return 0
  # repo_win 保持单反斜杠（cygpath -w 原生输出）；模式里的 \\ 在 bash 双引号内折回单反斜杠，
  # PowerShell -like 收到的才是真实路径形态。切勿对 repo_win 再做反斜杠转义（双重转义会永不命中）。
  local repo_win pids=()
  repo_win="$(cygpath -w "$REPO")"
  mapfile -t pids < <(powershell.exe -NoProfile -Command \
    "Get-CimInstance Win32_Process -Filter \"Name='python.exe' OR Name='node.exe'\" |
     Where-Object { \$_.ExecutablePath -and \$_.ExecutablePath -like '${repo_win}\\'$(basename "$WIN_DESKTOP")'\\build*' } |
     ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -PassThru | Select-Object -ExpandProperty Id }" \
    2>/dev/null | tr -d '\r' | grep -E '^[0-9]+$' || true)
  if [[ ${#pids[@]} -gt 0 ]]; then
    warn "已终止 ${#pids[@]} 个构建残留进程（占用 payload）: ${pids[*]}"
  fi
}

# --------------------------------------------------------------------------
# detach —— 生成本地 wrapper（钉 cwd + 系统 Git bash + 日志落盘），注册并启动
# Windows 计划任务。进程完全脱离当前终端/会话，终端关了照跑；日志可回读。
detach_build() {
  need_cmd schtasks
  mkdir -p "$STAMPS"   # 新 checkout 首次 --detach 时目录可能尚不存在（否则写 wrapper 即被 set -e 终止）
  local repo_win script_win bash_win log log_win wrapper tn extra=""
  repo_win="$(cygpath -w "$REPO")"
  script_win="$(cygpath -w "$0")"
  bash_win=""
  for c in "/c/Program Files/Git/bin/bash.exe" "/d/Program Files/Git/bin/bash.exe"; do
    [[ -f "$c" ]] && { bash_win="$(cygpath -w "$c")"; break; }
  done
  [[ -n "$bash_win" ]] || bash_win="$(cygpath -w "$(which bash)")"
  # cmd 特殊字符（& % ^）在 wrapper 里会被截断/展开，拒绝这种路径，避免对错误的树出包
  [[ "$repo_win" != *[\&\%\^]* ]] || die "仓库路径含 cmd 特殊字符（& % ^），--detach 不可用：请换目录或前台运行"
  # 日志与 wrapper 落 .package-stamps/（运行时产物，已 gitignore），不弄脏仓库
  log="$STAMPS/package-$(basename "$REPO")-$START_AT.log"
  log_win="$(cygpath -w "$log")"
  wrapper="$STAMPS/package-dist-$(basename "$REPO").cmd"
  tn="SD-pkg-$(basename "$REPO")-$START_AT"
  # --force 必须透传，否则计划任务里 stamp 生效会静默产出旧包；
  # --allow-stale 同理，否则放行开关在后台进程里丢失，出包在日志里直接失败。
  extra=""
  [[ $FORCE -eq 1 ]] && extra="--force"
  [[ $ALLOW_STALE -eq 1 ]] && extra="${extra:+$extra }--allow-stale"
  cat > "$wrapper" <<EOF
@echo off
cd /d $repo_win
set SD_REPO=$repo_win
set SD_PACKAGE_BACKEND=$SD_PACKAGE_BACKEND
"$bash_win" "$script_win" $START_AT $extra > "$log_win" 2>&1
echo PKG_EXIT=%ERRORLEVEL% >> "$log_win"
EOF
  schtasks //create //tn "$tn" //tr "$(cygpath -w "$wrapper")" //sc once //st 23:59 //f >/dev/null 2>&1 \
    || die "计划任务创建失败（权限/组策略？）: $tn"
  schtasks //run //tn "$tn" >/dev/null 2>&1 \
    || die "计划任务启动失败: $tn"
  log "已挂独立计划任务: $tn（进程脱离本终端，关掉也照跑）"
  log "  日志: $log_win（出现 PKG_EXIT 即终态）"
  log "  收尾: schtasks //delete //tn \"$tn\" //f"
}

# --------------------------------------------------------------------------
# gate_update_feed —— Windows 侧的发布资产门禁（对齐 build-mac.sh 的 5f）
#
# macOS 从 #1217 起就在 5f 里硬校验 update feed：缺 latest-mac.yml、缺
# .zip.blockmap、yml 版本对不上、yml 没列出本次 zip，任何一条都直接 die。
# Windows 侧此前没有对应门禁，于是 44d09cd6 把 CI 的上传路径从「整个
# release/ 目录」收窄为「只传 setup.exe」时，这个退化没有任何东西拦得住：
# electron-updater 在客户端拉 latest.yml 会 404，checkForUpdates() 被 reject，
# updater.ts 只写一行 log（"update check failed"），卡片永远不出现 —— 用户
# 侧表现为「自动升级不存在」，且不弹任何错误。#1873 报的就是这个。
#
# 门禁与 mac 保持同一形状，包括 blockmap 的命名契约：
# electron-builder 26.x 给 NSIS 产的是 <carrier>.exe.blockmap（追加），而
# electron-updater 的 Provider.getBlockMapFiles() 请求 `${installerUrl}.blockmap`。
# 所以只有 <carrier>.exe.blockmap 是可取的；同名旧命名的残留必须判失败。
gate_update_feed() {
  local carrier="$1"
  local dir; dir="$(dirname "$carrier")"
  local name; name="$(basename "$carrier")"
  local yml="$dir/latest.yml"

  [[ -f "$yml" ]] || die "update feed: 缺 latest.yml（NSIS target 没写更新信息 —— electron-builder.yml 的 publish 段还在吗？）"

  local blockmap="$carrier.blockmap"
  [[ -f "$blockmap" ]] || die "update feed: 缺 $name.blockmap（差分下载数据没有写出来；重跑 electron-builder 的 NSIS target 再回来）"

  # F11：feed 必须描述本次构建。过期 yml 会把错版本推给所有用户。
  local yml_version; yml_version="$(sed -n 's/^version: *//p' "$yml" | head -1)"
  local exe_version; exe_version="$(printf '%s' "$name" | sed -n 's/^ScienceDiscovery-\(.*\)-win-x64-setup\.exe$/\1/p')"
  [[ -n "$exe_version" ]] || die "update feed: 无法从 '$name' 解出版本号（artifactName 模板变了？）"
  [[ "$yml_version" = "$exe_version" ]] \
    || die "update feed: latest.yml 版本 '$yml_version' != 本次构建 $exe_version —— 过期更新信息"

  # yml 必须点名本次的 carrier，否则客户端会去下一个装不存在的文件。
  grep -q "url: $name" "$yml" \
    || die "update feed: latest.yml 没有列出本次安装包 '$name' —— 过期更新信息"

  echo ""
  echo "=== release asset manifest（Windows，跟 mac 一样人工上传） ==="
  printf '  %-52s %12s bytes\n' "$name" "$(stat -c %s "$carrier" 2>/dev/null || stat -f %z "$carrier")"
  printf '  %-52s %12s bytes\n' "$name.blockmap" "$(stat -c %s "$blockmap" 2>/dev/null || stat -f %z "$blockmap")"
  printf '  %-52s %12s bytes\n' "latest.yml" "$(stat -c %s "$yml" 2>/dev/null || stat -f %z "$yml")"
  echo "======================================================================="
  echo "三件套必须一起上传到同一个 GitHub Release；只传 exe 等于没有自动升级："
  echo "  gh release upload v<version> \\"
  echo "    '$name' '$name.blockmap' 'latest.yml' --clobber"
  echo "(更新源由 electron-builder.yml 的 publish 段冻结 —— D4 §5 iron rule)"
}

# --------------------------------------------------------------------------
# build_version / this_build_installer —— 本次构建的安装包叫什么名字
#
# electron-builder 按 electron-builder.yml 的 artifactName 把安装包命名为
# ScienceDiscovery-<version>-win-x64-setup.exe，version 取自壳目录的
# package.json。release/ 是普通目录，上一版的安装包经常还留在里面：
# 早先这里用 `ls ScienceDiscovery-*-win-x64-setup.exe | head -1` 找安装包，
# 名称排序后取第一个，目录里同时有 0.4.0 和 0.4.3 时取到的是 0.4.0 ——
# 出包已经成功，脚本却拿旧包去核对新的 latest.yml，以「版本不一致」收场。
# 所以按版本号把文件名拼出来。版本号读不到时由 do_dist 中止：猜一个版本号
# 去找安装包，和取第一个没有区别。
# 两个函数都只做计算、不检查文件、不调用 die，所以放在 $(...) 里也安全。
# （会 die 的检查不能放进 $(...)：命令替换在子进程里运行，die 只能结束那个
# 子进程，调用它的那一行照常往下走。）
build_version() {
  sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$WIN_DESKTOP/package.json" | head -1
}
this_build_installer() {
  printf '%s\n' "$WIN_DESKTOP/release/ScienceDiscovery-$1-win-x64-setup.exe"
}

# --------------------------------------------------------------------------
# dist —— shell 打包 + payload 组装 + NSIS 安装包
do_dist() {
  local fp; fp="$(head_fp)-$SD_PACKAGE_BACKEND"
  # 本次构建的版本号。读不到就中止：猜一个版本号去找安装包，和按通配符
  # 取第一个没有区别。判断写在赋值之后（不放进 $(...)），所以版本号为空
  # 时这一行能真正终止脚本。
  local version
  version="$(build_version)"
  [[ -n "$version" ]] || die "读不到 $WIN_DESKTOP/package.json 的 version，无法确定本次构建的安装包文件名"
  # 首次出包时 release/ 里还没有本次构建的安装包：此时为空，走下面的重新出包
  local exe=""
  if [[ -f "$(this_build_installer "$version")" ]]; then exe="$(this_build_installer "$version")"; fi
  # 最后一道防线：dist 是唯一真正把产物装进安装包的阶段，所以它自己也检查
  # 一次。`bash package-sd-windows.sh dist` 是常用入口（CI 走的也是这个），
  # 那条路径完全绕过 do_code 的 stamp 判断 —— 上游 job 自己 `pnpm build` 过
  # 就没问题，但如果那一步因为缓存或手改而陈旧，这里能拦住。
  # 这道检查放在「跳过」判断之前，跳过与重新出包两条路都要过。stamp 只认
  # HEAD：同一个 HEAD 下 code 阶段重新构建之后，dist 的 stamp 仍然有效，
  # 直接返回的是上一轮的安装包，装进去的是重新构建之前的旧界面。
  # 陈旧就失败，不只是告警：这个阶段产出的就是发布出去的安装包，告警写进
  # 几百页日志里没人会看。确认要出的就是当前内容时，显式加 --allow-stale。
  # --force 只是忽略阶段缓存，它不放过陈旧的产物。
  # 退出码先存进变量再判断：`if ! gate; then` 里的 $? 只剩 0 和 1，
  # 「检查没能运行」会被当成「陈旧」。
  local freshness
  gate_artifact_freshness && freshness=0 || freshness=$?
  if [[ $freshness -eq 2 ]]; then
    die "产物新鲜度检查没能运行（见上）。检查读不了的文件，重建也修不好。"
  elif [[ $freshness -ne 0 ]]; then
    if [[ $ALLOW_STALE -eq 1 ]]; then
      warn "产物比源码旧（见上），按 --allow-stale 继续出包。这个包会带上旧行为，"
      warn "例如设置页缺「检查更新」、自定义模型测试连接返回 404。"
    else
      die "产物比源码旧（见上）。这个包会带上旧行为，例如设置页缺「检查更新」、自定义模型测试连接返回 404。先跑 code 阶段重建；确认要出的就是当前内容，加 --allow-stale。"
    fi
  fi
  if stage_done dist "$fp" && [[ -n "$exe" ]]; then
    # The stamp says this HEAD already produced an installer. It does not say
    # the release is still shippable: release/ is a plain directory, so the
    # feed files can be deleted, renamed, or left behind by a hand-run
    # electron-builder between two invocations. Gate the short-circuit too —
    # otherwise the fast path (the one local releases actually take, since
    # --force is not passed) is the one path with no check at all (#1873).
    gate_update_feed "$exe"
    log "== dist: 跳过（HEAD $fp 已出包: $(basename "$exe")） =="; return 0
  fi
  clean_orphans
  # CI 只从 dist 进入（上游的 uv sync 会卸掉 PyInstaller），assemble 之前必须确认
  ensure_services_pyinstaller
  log "== dist: 壳目录（$(basename "$WIN_DESKTOP")）依赖 =="
  pnpm -C "$WIN_DESKTOP" install --frozen-lockfile

  # 先编启动器，再让 assemble 以 --expect-sdbox 语义组包：编不出来就在
  # 跑完几十分钟的 NSIS 之前失败，而不是发一个不带启动器的安装包。
  SD_EXPECT_SDBOX=1
  ensure_sdbox || SD_EXPECT_SDBOX=0
  log "== dist: shell 打包、payload 组装和自检、NSIS 安装包 =="
  SD_EXPECT_SDBOX="$SD_EXPECT_SDBOX" pnpm -C "$WIN_DESKTOP" dist --publish never

  local exe2=""
  if [[ -f "$(this_build_installer "$version")" ]]; then exe2="$(this_build_installer "$version")"; fi
  [[ -n "$exe2" ]] || die "未找到安装包产物 $(this_build_installer "$version")（electron-builder 的 NSIS target 没有写出来；release/ 里其他版本的安装包不算本次产物）"
  gate_update_feed "$exe2"
  log "出包完成: $exe2 ($(du -h "$exe2" | cut -f1))"
  mark_done dist "$fp"
}

# --------------------------------------------------------------------------
main() {
  [[ -f "$REPO/package.json" ]] || die "仓库路径无效: $REPO（可用 SD_REPO 环境变量覆盖）"
  # 钉死工作目录：无头运行（计划任务）的默认 cwd 是 C:\Windows\System32，
  # 会让 jw 日志相对路径解析炸掉（见头部坑 5）
  cd "$REPO"
  # 全程输出镜像到日志文件，中断后可凭日志定位续跑阶段
  local log_file; log_file="${SD_LOG:-/tmp/package-sd-$(date +%Y%m%d-%H%M%S).log}"
  exec > >(tee "$log_file") 2>&1
  log "日志镜像: $log_file"
  if [[ "$START_AT" == "check" ]]; then do_check; exit 0; fi
  # 干净工作树检查必须对续跑入口（data/sea/dist/--detach）同样生效：
  # assemble 用 HEAD 写 version.json，脏树会出"提交与实际源码不符"的包。
  # 注意 check（只读预检）不要求干净树。
  [[ -n "$(git -C "$REPO" status --porcelain)" ]] && die "工作树有未提交改动，出包要求干净工作树（提交或 stash 后重试）"
  do_check
  if [[ $DETACH -eq 1 ]]; then
    log "detach 模式：移交独立计划任务，本终端退出不影响出包"
    detach_build
    exit 0
  fi
  local started=0
  for s in "${STAGES[@]}"; do
    [[ $started -eq 0 && "$s" != "$START_AT" && "$START_AT" != "all" ]] && continue
    started=1
    local t0=$SECONDS
    case "$s" in
      code) do_code ;;
      data) do_data ;;
      sea)  do_sea ;;
      dist) do_dist ;;
    esac
    log "阶段 $s 用时 $((SECONDS - t0))s"
  done
  log "全部完成。stamp 目录: $STAMPS"
}
main
