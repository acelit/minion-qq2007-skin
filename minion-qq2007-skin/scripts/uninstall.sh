#!/usr/bin/env bash
# 卸载 QQ 2007 小黄人皮肤：停掉两个 launchd 代理，移除页面上的注入，删掉运行时。
#
#   bash scripts/uninstall.sh            # 停代理 + 移除注入 + 删 ~/.qoder/skin
#   bash scripts/uninstall.sh --keep     # 同上，但保留 ~/.qoder/skin 里的自定义素材

set -euo pipefail

SKIN_DIR="$HOME/.qoder/skin"
AGENTS="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"
KEEP=0
[[ "${1:-}" == "--keep" ]] && KEEP=1

echo "==> 停止 launchd 代理"
for label in com.qoder.skin com.qoder.skin-arm; do
  launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
  rm -f "$AGENTS/$label.plist"
done

if [[ -f "$SKIN_DIR/inject.js" ]]; then
  echo "==> 移除页面上的皮肤并刷新"
  node "$SKIN_DIR/inject.js" --remove || echo "（Qoder 没在跑或没有调试端口，跳过）"
fi

if [[ "$KEEP" == "1" ]]; then
  echo "==> 保留 $SKIN_DIR"
else
  echo "==> 删除 $SKIN_DIR"
  rm -rf "$SKIN_DIR"
fi

echo "==> 完成。"
