#!/usr/bin/env bash
# 把 QQ 2007 小黄人皮肤装到任意 Electron 桌面客户端（macOS）。
#
#   bash scripts/install.sh                                  # 本机只有一个候选宿主时自动用它
#   bash scripts/install.sh --host Qianwen                   # 指定 userData 目录名，可重复
#   bash scripts/install.sh --host all                       # 本机所有带端口/在跑的 Electron 宿主
#   bash scripts/install.sh --app /Applications/X.app --user-data "$HOME/Library/Application Support/X"
#   bash scripts/install.sh --dir ~/.qq2007-skin             # 自定义安装目录
#
# 环境变量：
#   QQSKIN_DIR  安装目录，默认 ~/.qq2007-skin
#   NODE_BIN    node 可执行文件，默认取 PATH 里的 node

set -euo pipefail

SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ASSETS="$SKILL_DIR/assets"
SKIN_DIR="${QQSKIN_DIR:-$HOME/.qq2007-skin}"
AGENTS="$HOME/Library/LaunchAgents"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
UID_NUM="$(id -u)"

WANTED=()
MANUAL_APP=""
MANUAL_USER_DATA=""

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) WANTED+=("${2:-}"); shift 2 ;;
    --host=*) WANTED+=("${1#--host=}"); shift ;;
    --app) MANUAL_APP="${2:-}"; shift 2 ;;
    --app=*) MANUAL_APP="${1#--app=}"; shift ;;
    --user-data) MANUAL_USER_DATA="${2:-}"; shift 2 ;;
    --user-data=*) MANUAL_USER_DATA="${1#--user-data=}"; shift ;;
    --dir) SKIN_DIR="${2:-}"; shift 2 ;;
    --dir=*) SKIN_DIR="${1#--dir=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1"; usage; exit 1 ;;
  esac
done

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'
}

host_key() {
  "$NODE_BIN" -e '
    const c = require("crypto"), fs = require("fs");
    let p = process.argv[1];
    try { p = fs.realpathSync(p); } catch (e) {}
    console.log(c.createHash("sha256").update(p).digest("hex").slice(0, 12));
  ' "$1"
}

# --app 可以给 .app 包，也可以直接给 Contents/MacOS 里的可执行文件
app_bin_of() {
  local app="$1"
  [[ -x "$app" && ! -d "$app" ]] && { printf '%s' "$app"; return 0; }
  local macos="$app/Contents/MacOS"
  [[ -d "$macos" ]] || return 1
  local f
  for f in "$macos"/*; do
    [[ -f "$f" && -x "$f" ]] && { printf '%s' "$f"; return 0; }
  done
  return 1
}

# 已经有别的代理在负责这个宿主的调试端口（比如宝可梦桌宠的 host-cdp），就别再抢
arm_owner_of() {
  local ud="$1" p base
  for p in "$AGENTS"/*.plist; do
    [[ -e "$p" ]] || continue
    base="$(basename "$p")"
    [[ "$base" == com.qq2007skin.* ]] && continue
    grep -qF "$ud" "$p" || continue
    if [[ "$base" == *host-cdp* || "$base" == *arm* ]] || grep -q 'remote-debugging-port' "$p"; then
      printf '%s' "$p"
      return 0
    fi
  done
  return 1
}

echo "==> QQ 2007 小黄人皮肤 · 安装"

[[ "$(uname)" == "Darwin" ]] || { echo "错误：只支持 macOS。"; exit 1; }
[[ -n "$NODE_BIN" ]] || { echo "错误：找不到 node，需要 Node >= 21。"; exit 1; }
"$NODE_BIN" -e 'process.exit(parseInt(process.versions.node, 10) >= 21 ? 0 : 1)' \
  || { echo "错误：Node 版本过低（需要 >= 21，内置 WebSocket）。"; exit 1; }

# 1) 选宿主
NAMES=(); USER_DATAS=(); KEYS=(); APP_BINS=()

if [[ -n "$MANUAL_APP" || -n "$MANUAL_USER_DATA" ]]; then
  [[ -n "$MANUAL_APP" && -n "$MANUAL_USER_DATA" ]] || { echo "错误：--app 和 --user-data 必须成对给出。"; exit 1; }
  [[ -d "$MANUAL_USER_DATA" ]] || { echo "错误：userData 目录不存在：$MANUAL_USER_DATA"; exit 1; }
  BIN="$(app_bin_of "$MANUAL_APP")" || { echo "错误：找不到可执行文件：$MANUAL_APP"; exit 1; }
  NAMES+=("$(basename "$MANUAL_USER_DATA")")
  USER_DATAS+=("$MANUAL_USER_DATA")
  KEYS+=("$(host_key "$MANUAL_USER_DATA")")
  APP_BINS+=("$BIN")
else
  CANDIDATES=()
  while IFS= read -r line; do
    [[ -n "$line" ]] && CANDIDATES+=("$line")
  done < <(
    "$NODE_BIN" -e '
      const { scanHosts, selectHosts } = require(process.argv[1]);
      const wanted = process.argv.slice(2);
      scanHosts().then((all) => {
        for (const h of selectHosts(all, wanted)) {
          console.log([h.name, h.userData, h.key, h.appBin || ""].join("\t"));
        }
      });
    ' "$ASSETS/hosts.js" ${WANTED[@]+"${WANTED[@]}"}
  )

  if [[ ${#WANTED[@]} -eq 0 ]]; then
    if [[ ${#CANDIDATES[@]} -eq 0 ]]; then
      echo "错误：本机没有发现带调试端口或正在运行的 Electron 客户端。"
      echo "      先把目标客户端打开再跑一次，或用 --app + --user-data 手动指定。"
      exit 1
    fi
    if [[ ${#CANDIDATES[@]} -gt 1 ]]; then
      echo "本机有多个候选宿主，请用 --host 指定（可重复），或 --host all："
      printf '  %s\n' "${CANDIDATES[@]}"
      exit 1
    fi
  fi

  [[ ${#CANDIDATES[@]} -gt 0 ]] || { echo "错误：没有匹配的宿主。当前候选："; "$NODE_BIN" "$ASSETS/hosts.js" --list; exit 1; }

  for line in "${CANDIDATES[@]}"; do
    IFS=$'\t' read -r name ud key bin <<< "$line"
    NAMES+=("$name"); USER_DATAS+=("$ud"); KEYS+=("$key"); APP_BINS+=("$bin")
  done
fi

echo "==> 目标宿主："
for i in "${!NAMES[@]}"; do
  echo "    ${NAMES[$i]}  ←  ${APP_BINS[$i]:-(未识别可执行文件，只装自愈，不装启动代理)}"
done

# 2) 运行时整包复制到安装目录（注入器按 __dirname 找同级素材）
echo "==> 复制皮肤运行时到 $SKIN_DIR"
mkdir -p "$SKIN_DIR"
rm -f "$SKIN_DIR/disabled" "$SKIN_DIR"/arm-*.disable   # 重装即恢复自愈
cp -R "$ASSETS/." "$SKIN_DIR/"

# 3) 记录选中的宿主，注入器以后只碰这些
"$NODE_BIN" -e '
  const fs = require("fs");
  const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
  const hosts = lines.map((l) => { const [name, userData] = l.split("\t"); return { name, userData }; });
  fs.writeFileSync(process.argv[2], JSON.stringify({ hosts }, null, 2) + "\n");
' <(for i in "${!NAMES[@]}"; do printf '%s\t%s\n' "${NAMES[$i]}" "${USER_DATAS[$i]}"; done) "$SKIN_DIR/hosts.json"

# 4) 皮肤自愈代理：宿主渲染进程会不定时重载，20 秒补一次
echo "==> 写入 launchd 代理"
mkdir -p "$AGENTS"
WATCH_PATHS=""
for ud in "${USER_DATAS[@]}"; do
  WATCH_PATHS="$WATCH_PATHS        <string>$(xml_escape "$ud/DevToolsActivePort")</string>"$'\n'
done
cat > "$AGENTS/com.qq2007skin.heal.plist" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>com.qq2007skin.heal</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(xml_escape "$NODE_BIN")</string>
        <string>$(xml_escape "$SKIN_DIR/inject.js")</string>
        <string>--heal</string>
    </array>
    <key>WatchPaths</key>
    <array>
$WATCH_PATHS    </array>
    <key>StartInterval</key><integer>20</integer>
    <key>RunAtLoad</key><true/>
    <key>ThrottleInterval</key><integer>5</integer>
    <key>StandardOutPath</key><string>$(xml_escape "$SKIN_DIR/inject.log")</string>
    <key>StandardErrorPath</key><string>$(xml_escape "$SKIN_DIR/inject.log")</string>
</dict>
</plist>
XML
launchctl bootout "gui/$UID_NUM/com.qq2007skin.heal" 2>/dev/null || true
launchctl bootstrap "gui/$UID_NUM" "$AGENTS/com.qq2007skin.heal.plist"

# 5) 宿主代理：等客户端自己退出后，带调试端口重新拉起（不杀进程）
KEEP_KEYS=" ${KEYS[*]} "
for i in "${!NAMES[@]}"; do
  name="${NAMES[$i]}"; ud="${USER_DATAS[$i]}"; key="${KEYS[$i]}"; bin="${APP_BINS[$i]}"
  label="com.qq2007skin.arm.$key"
  plist="$AGENTS/$label.plist"

  if [[ -z "$bin" ]]; then
    echo "    $name：识别不到可执行文件，跳过启动代理（皮肤会在宿主带端口启动后自动注入）"
    continue
  fi
  if owner="$(arm_owner_of "$ud")"; then
    echo "    $name：已有代理在管调试端口，跳过：$owner"
    continue
  fi

  cat > "$plist" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$label</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(xml_escape "$NODE_BIN")</string>
        <string>$(xml_escape "$SKILL_DIR/scripts/arm.js")</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>SKIN_ARM_APP_BIN</key><string>$(xml_escape "$bin")</string>
        <key>SKIN_ARM_USER_DATA</key><string>$(xml_escape "$ud")</string>
        <key>SKIN_ARM_NAME</key><string>$(xml_escape "$name")</string>
        <key>SKIN_ARM_LOG</key><string>$(xml_escape "$SKIN_DIR/arm-$key.log")</string>
    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>$(xml_escape "$SKIN_DIR/arm-$key.log")</string>
    <key>StandardErrorPath</key><string>$(xml_escape "$SKIN_DIR/arm-$key.log")</string>
</dict>
</plist>
XML
  launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$UID_NUM" "$plist"
  echo "    $name：启动代理已装（$label）"
done

# 6) 清掉这次没选中的旧启动代理，避免它去拉起已经不打算换肤的客户端
for p in "$AGENTS"/com.qq2007skin.arm.*.plist; do
  [[ -e "$p" ]] || continue
  base="$(basename "$p" .plist)"
  key="${base##*.}"
  [[ "$KEEP_KEYS" == *" $key "* ]] && continue
  launchctl bootout "gui/$UID_NUM/$base" 2>/dev/null || true
  rm -f "$p"
  echo "    已移除不再需要的启动代理：$base"
done

# 7) 立刻试一次注入；宿主没带调试端口时会失败，交给代理在下次重启后补
echo "==> 首次注入"
if "$NODE_BIN" "$SKIN_DIR/inject.js"; then
  echo "==> 完成：皮肤已生效。"
else
  echo "==> 宿主当前没有调试端口，皮肤还没生效。"
  echo "    正常退出一次客户端，启动代理会自动带调试端口把它拉起来，然后皮肤自动注入。"
  echo "    进度看 $SKIN_DIR/arm-*.log 和 $SKIN_DIR/inject.log。"
fi
