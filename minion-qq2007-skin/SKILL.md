---
name: minion-qq2007-skin
description: "给任意 Electron 桌面 AI 客户端（Qoder / 千问办公 / Workbuddy / 豆包 / DeepSeek / Codex 等）换上 QQ 2007 风格的小黄人皮肤：QQ 蓝浅色主题、顶部 QQ 标题栏、右侧可折叠的「我的资料」QQ 秀资料卡、侧边栏小黄人头像卡、新任务页冲浪小黄人。通过 CDP 零侵入注入，不改 app.asar、不破坏签名，客户端升级不会失效，渲染进程重载后自动补回。当用户说「换皮肤」「QQ 2007 皮肤」「小黄人皮肤」「把客户端变成 QQ 风格」「卸载皮肤」「皮肤没生效」时使用。仅 macOS，需要 Node >= 21。"
license: MIT
---

# QQ 2007 小黄人皮肤

把桌面 AI 客户端换成 QQ 2007 的样子。做法是 CDP 注入：不改 `app.asar`、不破坏签名，客户端升级也不会失效。

不绑定具体产品 —— 只要是 Electron、能带 `--remote-debugging-port` 启动，就能被发现和注入。部件靠通用锚点挂载，锚点对不上的部件会自动跳过（见「已知边界」）。

## 装了什么

| 位置 | 内容 |
| --- | --- |
| `~/.qq2007-skin/` | 注入器 `inject.js` + 宿主发现 `hosts.js` + 素材服务 `serve-assets.js` + `cyber-neon.css` + 素材 + `hosts.json`（记录选中的宿主） |
| `~/Library/LaunchAgents/com.qq2007skin.heal.plist` | 自愈代理：每 20 秒检查一次，皮肤不在页面上就重新注入 |
| `~/Library/LaunchAgents/com.qq2007skin.arm.<key>.plist` | 宿主代理（每个宿主一个）：等客户端自己退出后，带 `--remote-debugging-port=0` 重新拉起 |

## 安装

```bash
bash scripts/install.sh                              # 本机只有一个候选宿主时自动用它
bash scripts/install.sh --host Qianwen               # 指定 userData 目录名，可重复
bash scripts/install.sh --host all                   # 本机所有带端口/在跑的 Electron 宿主
bash scripts/install.sh --app /Applications/X.app --user-data "$HOME/Library/Application Support/X"
```

只支持 macOS，需要 Node >= 21（注入器用内置 WebSocket）。安装目录可用 `--dir` 或 `QQSKIN_DIR` 改。

`node assets/hosts.js --list` 可以先看本机有哪些候选宿主。已有别的代理在管同一个宿主的调试端口（比如宝可梦桌宠的 `com.pokepet.host-cdp.*`）时，安装器会跳过自己的 arm 代理，避免两个代理抢同一个客户端。

## 为什么需要「退出一次客户端」

调试端口只能在进程启动时给，而注入走 CDP。所以第一次安装后：

1. 客户端当前没带调试端口 → 首次注入会失败，这是预期内的。
2. 正常退出客户端（不要强杀），arm 代理会立刻用同一个可执行文件带端口把它拉起来。
3. 自愈代理检测到端口后自动注入，日志在 `~/.qq2007-skin/inject.log`。

arm 代理**不会杀进程**，只在客户端自己退出后重启它。想彻底关掉又不被拉起，`touch ~/.qq2007-skin/arm-<key>.disable`。

## 验证是否生效

```bash
tail -20 ~/.qq2007-skin/inject.log          # 期望看到「QQ 2007 皮肤已生效（N/N 个宿主）」
tail -5  ~/.qq2007-skin/arm-*.log           # 期望看到「已验证：端口 …」
```

页面上应该出现五处：QQ 蓝标题栏、右侧「我的资料」资料卡、侧边栏头像卡 + 搜索框、新任务页的冲浪小黄人、整体 QQ 蓝浅色配色。资料卡会盖住右侧面板一小块，点卡片右上角 `»` 折叠，折叠状态会记住。

单独对某个宿主操作：`node ~/.qq2007-skin/inject.js --host <名字>`，加 `--remove` 移除。

## 换素材

改 `~/.qq2007-skin/` 下的文件后跑 `node ~/.qq2007-skin/inject.js` 立即生效：

| 文件 | 用途 | 建议 |
| --- | --- | --- |
| `qq/avatar.png` | 侧边栏头像卡 | 方形 PNG，40×40 以上 |
| `qq/qqshow.png` | 右侧 QQ 秀立绘 | 132×170 比例 |
| `qq/qq-surfing.png` | 新任务页冲浪公仔 | 需自带透明通道，显示 96×96 |
| `qq/qq-level-{star,moon,sun,crown}.png` | 资料卡等级图标 | 小图标 |
| `avatar-gallery/` | 头像选择器里的头像库（6 个分类 / 102 张） | 任意 PNG/JPG，只读一层 |
| `qqshow-assets/` + `qqshow-data.json` | QQ 秀换装库（20 个分类 / 1239 件） | 保持两者配套 |

`cyber-neon.css` 里的 `--color-*` 变量是整套配色，改完同样重跑注入器。

## 卸载

```bash
bash scripts/uninstall.sh            # 停代理 + 移除注入 + 删 ~/.qq2007-skin
bash scripts/uninstall.sh --keep     # 同上，但保留自定义素材
bash scripts/uninstall.sh --legacy   # 额外清掉旧版（com.qoder.skin* 代理 + ~/.qoder/skin）
```

只跑 `node ~/.qq2007-skin/inject.js --remove` 也行，但自愈代理会在 20 秒内把皮肤装回去；`--remove` 会写 `~/.qq2007-skin/disabled` 让自愈停手，删掉这个文件即恢复。

## 已知边界

- **实测情况**：Qoder 全量生效；千问办公能注入成功（顶栏、资料卡、头像库、QQ 秀库都挂上），但主题变量只匹配到少量、侧边栏头像卡和冲浪公仔没挂上。Workbuddy / 豆包 / DeepSeek / Codex 等未逐一实测。
- 皮肤强制浅色 QQ 蓝配色。客户端处于深色模式时，个别直接写死深色的规则可能残留。
- 主题换色靠在页面里扫样式表，把「语义工具类 → CSS 变量」对出来再覆盖；客户端不用这类变量时只能改到通用规则（滚动条、代码块、选区等）。
- 部件锚点是通用的（`aside` / `nav` / `h1[class*="greeting"]` 等），客户端改版后个别部件可能挂不上，需要更新 `inject.js`。
- 页面 CSP 不允许 `file:` 图片时，QQ 秀素材改走本地 HTTP 服务（`serve-assets.js`，默认端口 47821）。
