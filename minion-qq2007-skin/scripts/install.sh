#!/usr/bin/env bash
# 把 QQ 2007 小黄人皮肤装到 Qoder（macOS）。
#
#   bash scripts/install.sh
#
# 环境变量（都有默认值）：
#   QODER_APP_BIN    Qoder 可执行文件，默认 /Applications/Qoder.app/Contents/MacOS/Qoder
#   QODER_USER_DATA  Qoder userData 目录，默认 ~/Library/Application Support/com.qoder.app.stable
#   NODE_BIN         node 可执行文件，默认取 PATH 里的 node

set -euo pipefail

SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ASSETS="$SKILL_DIR/assets"
SKIN_DIR="$HOME/.qoder/skin"
AGENTS="$HOME/Library/LaunchAgents"
SKIN_PLIST="$AGENTS/com.qoder.skin.plist"
ARM_PLIST="$AGENTS/com.qoder.skin-arm.plist"
APP_BIN="${QODER_APP_BIN:-/Applications/Qoder.app/Contents/MacOS/Qoder}"
USER_DATA="${QODER_USER_DATA:-$HOME/Library/Application Support/com.qoder.app.stable}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
UID_NUM="$(id -u)"

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'
}

echo "==> QQ 2007 小黄人皮肤 · 安装"

[[ "$(uname)" == "Darwin" ]] || { echo "错误：只支持 macOS。"; exit 1; }
[[ -n "$NODE_BIN" ]] || { echo "错误：找不到 node，需要 Node >= 21。"; exit 1; }
"$NODE_BIN" -e 'process.exit(parseInt(process.versions.node, 10) >= 21 ? 0 : 1)' \
  || { echo "错误：Node 版本过低（需要 >= 21，内置 WebSocket）。"; exit 1; }
[[ -x "$APP_BIN" ]] || { echo "错误：找不到 Qoder 可执行文件：$APP_BIN（用 QODER_APP_BIN 指定）"; exit 1; }
[[ -d "$USER_DATA" ]] || { echo "错误：找不到 Qoder userData：$USER_DATA（用 QODER_USER_DATA 指定）"; exit 1; }

# 1) 运行时整包复制到 ~/.qoder/skin（注入器按 __dirname 找同级素材）
echo "==> 复制皮肤运行时到 $SKIN_DIR"
mkdir -p "$SKIN_DIR"
rm -f "$SKIN_DIR/disabled" "$SKIN_DIR/arm.disable"   # 重装即恢复自愈
cp -R "$ASSETS/." "$SKIN_DIR/"

# 2) 皮肤自愈代理：Qoder 渲染进程会不定时重载，20 秒补一次
echo "==> 写入 launchd 代理"
mkdir -p "$AGENTS"
cat > "$SKIN_PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>com.qoder.skin</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(xml_escape "$NODE_BIN")</string>
        <string>$(xml_escape "$SKIN_DIR/inject.js")</string>
        <string>--heal</string>
    </array>
    <key>WatchPaths</key>
    <array><string>$(xml_escape "$USER_DATA/DevToolsActivePort")</string></array>
    <key>StartInterval</key><integer>20</integer>
    <key>RunAtLoad</key><true/>
    <key>ThrottleInterval</key><integer>5</integer>
    <key>StandardOutPath</key><string>$(xml_escape "$SKIN_DIR/inject.log")</string>
    <key>StandardErrorPath</key><string>$(xml_escape "$SKIN_DIR/inject.log")</string>
</dict>
</plist>
XML
launchctl bootout "gui/$UID_NUM/com.qoder.skin" 2>/dev/null || true
launchctl bootstrap "gui/$UID_NUM" "$SKIN_PLIST"

# 3) 宿主代理：等 Qoder 自己退出后，带调试端口重新拉起。
#    已经装了宝可梦桌宠的宿主代理就跳过，避免两个代理抢同一个 Qoder。
EXISTING_ARM=""
for p in "$AGENTS"/com.pokepet.host-cdp.*.plist; do
  [[ -e "$p" ]] || continue
  if grep -qF "$USER_DATA" "$p"; then EXISTING_ARM="$p"; break; fi
done

if [[ -n "$EXISTING_ARM" ]]; then
  echo "==> 已存在同宿主的调试端口代理，跳过：$EXISTING_ARM"
else
  cat > "$ARM_PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>com.qoder.skin-arm</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(xml_escape "$NODE_BIN")</string>
        <string>$(xml_escape "$SKILL_DIR/scripts/arm.js")</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>SKIN_ARM_APP_BIN</key><string>$(xml_escape "$APP_BIN")</string>
        <key>SKIN_ARM_USER_DATA</key><string>$(xml_escape "$USER_DATA")</string>
        <key>SKIN_ARM_LOG</key><string>$(xml_escape "$SKIN_DIR/arm.log")</string>
    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>$(xml_escape "$SKIN_DIR/arm.log")</string>
    <key>StandardErrorPath</key><string>$(xml_escape "$SKIN_DIR/arm.log")</string>
</dict>
</plist>
XML
  launchctl bootout "gui/$UID_NUM/com.qoder.skin-arm" 2>/dev/null || true
  launchctl bootstrap "gui/$UID_NUM" "$ARM_PLIST"
fi

# 4) 立刻试一次注入；Qoder 没带调试端口时会失败，交给代理在下次重启后补
echo "==> 首次注入"
if "$NODE_BIN" "$SKIN_DIR/inject.js"; then
  echo "==> 完成：皮肤已生效。"
else
  echo "==> Qoder 当前没有调试端口，皮肤还没生效。"
  echo "    正常退出一次 Qoder，代理会自动带调试端口把它拉起来，然后皮肤自动注入。"
  echo "    进度看 $SKIN_DIR/arm.log 和 $SKIN_DIR/inject.log。"
fi
