---
name: minion-qq2007-skin
description: "给 Qoder 桌面端换上 QQ 2007 风格的小黄人皮肤：QQ 蓝浅色主题、顶部 QQ 标题栏、右侧可折叠的「我的资料」QQ 秀资料卡、侧边栏小黄人头像卡、新任务页冲浪小黄人。通过 CDP 零侵入注入，不改 app.asar、不破坏签名，Qoder 渲染进程重载后自动补回。当用户说「换皮肤」「QQ 2007 皮肤」「小黄人皮肤」「把 Qoder 变成 QQ 风格」「卸载皮肤」「皮肤没生效」时使用。仅 macOS，需要 Node >= 21。"
license: MIT
---

# QQ 2007 小黄人皮肤（Qoder）

把 Qoder 桌面端换成 QQ 2007 的样子。做法是 CDP 注入：不改 `app.asar`、不破坏签名，Qoder 升级也不会失效。

## 装了什么

| 位置 | 内容 |
| --- | --- |
| `~/.qoder/skin/` | 注入器 `inject.js` + `cyber-neon.css` + 素材（头像库、QQ 秀库、小黄人图） |
| `~/Library/LaunchAgents/com.qoder.skin.plist` | 自愈代理：每 20 秒检查一次，皮肤不在页面上就重新注入 |
| `~/Library/LaunchAgents/com.qoder.skin-arm.plist` | 宿主代理：等 Qoder 自己退出后，带 `--remote-debugging-port=0` 重新拉起 |

## 安装

```bash
bash scripts/install.sh
```

只支持 macOS，需要 Node >= 21（注入器用内置 WebSocket）。Qoder 装在非默认位置时用环境变量指路：

```bash
QODER_APP_BIN=/path/to/Qoder.app/Contents/MacOS/Qoder \
QODER_USER_DATA="$HOME/Library/Application Support/com.qoder.app.stable" \
bash scripts/install.sh
```

如果这台机器已经装了宝可梦桌宠，`install.sh` 会发现它的宿主代理已经负责调试端口，跳过自己的 arm 代理，避免两个代理抢同一个 Qoder。

## 为什么需要「退出一次 Qoder」

调试端口只能在进程启动时给，而注入走 CDP。所以第一次安装后：

1. Qoder 当前没带调试端口 → 首次注入会失败，这是预期内的。
2. 正常退出 Qoder（不要强杀），arm 代理会立刻用同一个可执行文件带端口把它拉起来。
3. 皮肤代理检测到端口后自动注入，日志在 `~/.qoder/skin/inject.log`。

arm 代理**不会杀进程**，只在 Qoder 自己退出后重启它。想彻底关掉 Qoder 又不被拉起，先 `touch ~/.qoder/skin/arm.disable`。

## 验证是否生效

```bash
tail -20 ~/.qoder/skin/inject.log     # 期望看到「QQ 2007 皮肤已生效!」
tail -5  ~/.qoder/skin/arm.log        # 期望看到「已验证：端口 …」
```

页面上应该出现五处：QQ 蓝标题栏、右侧「我的资料」资料卡、侧边栏头像卡 + 搜索框、新任务页的冲浪小黄人、整体 QQ 蓝浅色配色。资料卡会盖住右侧面板一小块，点卡片右上角 `»` 折叠，折叠状态会记住。

## 换素材

改 `~/.qoder/skin/` 下的文件后跑 `node ~/.qoder/skin/inject.js` 立即生效：

| 文件 | 用途 | 建议 |
| --- | --- | --- |
| `qq/avatar.png` | 侧边栏头像卡 | 方形 PNG，40×40 以上 |
| `qq/qqshow.png` | 右侧 QQ 秀立绘 | 132×170 比例 |
| `qq/qq-surfing.png` | 新任务页冲浪公仔 | 需自带透明通道，显示 96×96 |
| `qq/qq-level-{star,moon,sun,crown}.png` | 资料卡等级图标 | 小图标 |
| `avatar-gallery/` | 头像选择器里的头像库 | 任意 PNG |
| `qqshow-assets/` + `qqshow-data.json` | QQ 秀换装库 | 保持两者配套 |

`cyber-neon.css` 里的 `--color-*` 变量是整套配色，改完同样重跑注入器。

## 卸载

```bash
bash scripts/uninstall.sh          # 停代理 + 移除注入 + 删 ~/.qoder/skin
bash scripts/uninstall.sh --keep   # 同上，但保留自定义素材
```

只跑 `node ~/.qoder/skin/inject.js --remove` 也行，但自愈代理会在 20 秒内把皮肤装回去；`--remove` 会写 `~/.qoder/skin/disabled` 让自愈停手，删掉这个文件即恢复。

## 已知的边界

- 皮肤强制浅色 QQ 蓝配色。Qoder 处于深色模式时，个别直接写死深色的规则可能残留。
- Qoder 升级后如果改了渲染入口（`renderer/index.html`）或把语义类名换掉，注入器会找不到主页面或扫不出主题变量，这时需要更新 `inject.js` 里的 `findMainPage` / 主题扫描逻辑。
- 注入依赖 Qoder 的 `data-*` 锚点（`data-layout-sidebar-content`、`h1[data-new-chat-greeting]` 等），上游改版后个别部件可能挂不上。
