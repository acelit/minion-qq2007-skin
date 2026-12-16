#!/usr/bin/env bash
# 卸载 QQ 2007 小黄人皮肤：停掉 launchd 代理，移除页面上的注入，删掉运行时。
#
#   bash scripts/uninstall.sh            # 停代理 + 移除注入 + 删 ~/.qq2007-skin
#   bash scripts/uninstall.sh --keep     # 同上，但保留安装目录里的自定义素材
#   bash scripts/uninstall.sh --legacy   # 额外清掉旧版（com.qoder.skin* 代理 + ~/.qoder/skin）

set -euo pipefail

SKIN_DIR="${QQSKIN_DIR:-$HOME/.qq2007-skin}"
LEGACY_DIR="$HOME/.qoder/skin"
AGENTS="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
KEEP=0
LEGACY=0

for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --legacy) LEGACY=1 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$arg"; exit 1 ;;
  esac
done

bootout_label() { launchctl bootout "gui/$UID_NUM/$1" 2>/dev/null || true; }

remove_injection() {
  local dir="$1"
  [[ -f "$dir/inject.js" ]] || return 0
  if [[ -z "$NODE_BIN" ]]; then
    echo "（找不到 node，跳过移除 $dir 的页面注入）"
    return 0
  fi
  "$NODE_BIN" "$dir/inject.js" --remove || echo "（宿主没在跑或没有调试端口，跳过）"
}

echo "==> 停止 launchd 代理"
bootout_label com.qq2007skin.heal
rm -f "$AGENTS/com.qq2007skin.heal.plist"
for p in "$AGENTS"/com.qq2007skin.arm.*.plist; do
  [[ -e "$p" ]] || continue
  base="$(basename "$p" .plist)"
  bootout_label "$base"
  rm -f "$p"
done

if [[ "$LEGACY" == "1" ]]; then
  echo "==> 清理旧版（com.qoder.skin* + $LEGACY_DIR）"
  for label in com.qoder.skin com.qoder.skin-arm; do
    bootout_label "$label"
    rm -f "$AGENTS/$label.plist"
  done
  remove_injection "$LEGACY_DIR"
  if [[ "$KEEP" == "1" ]]; then
    echo "==> 保留 $LEGACY_DIR"
  else
    rm -rf "$LEGACY_DIR"
  fi
fi

echo "==> 移除页面上的皮肤并刷新"
remove_injection "$SKIN_DIR"

if [[ "$KEEP" == "1" ]]; then
  echo "==> 保留 $SKIN_DIR"
else
  echo "==> 删除 $SKIN_DIR"
  rm -rf "$SKIN_DIR"
fi

echo "==> 完成。"
