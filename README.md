# minion-qq2007-skin

给 **Qoder 桌面端**换上 QQ 2007 风格的小黄人皮肤 —— QQ 蓝浅色主题、顶部 QQ 标题栏、右侧可折叠的「我的资料」QQ 秀资料卡、侧边栏小黄人头像卡、新任务页冲浪小黄人。

全程 **CDP 零侵入注入**：不改 `app.asar`、不破坏代码签名、Qoder 升级不会失效。

> 仓库同时是一个 Qoder Skill：`minion-qq2007-skin/` 目录即 skill 本体，克隆后可直接安装。

## 效果

| 位置 | 内容 |
| --- | --- |
| 顶部 | QQ 蓝渐变标题栏「QQ 2007 – Qoder」+ 仿 QQ 窗口按钮 |
| 右侧 | 悬浮「我的资料 / 我的形象 / 个人空间」QQ 秀资料卡，小黄人立绘、等级、蓝钻、签名，可折叠 |
| 侧边栏 | 小黄人头像卡（昵称 + 在线状态）+ 搜索框 |
| 新任务页 | 官方涂鸦换成冲浪小黄人，正弦浮动 |
| 整体 | 40 个 QQ 蓝调色板变量覆盖 Qoder 的主题变量，滚动条、选区、焦点框、代码块全部配套 |

## 快速开始

```bash
git clone https://github.com/acelit/minion-qq2007-skin.git
cd minion-qq2007-skin/minion-qq2007-skin
bash scripts/install.sh
```

要求：macOS、Node >= 21、已安装 Qoder。

装完**正常退出一次 Qoder**，宿主代理会自动带调试端口把它拉起来，皮肤随即注入。之后每次启动都会自动带上皮肤。

## 工作原理

Qoder 的 Tailwind 工具类引用的是构建期混淆过的变量（`--q64287a` 这类，每版构建都会换），语义名只留在选择器里（`.bg-bg-container`、`.text-text-secondary`）。所以注入器不硬编码任何哈希，而是：

1. 读 `DevToolsActivePort` 拿到渲染进程的 CDP 端口；
2. 在页面里扫 `document.styleSheets`，把「语义工具类 → 混淆变量」对出来，再按 QQ 调色板覆盖；
3. 用 Qoder 稳定的 `data-*` 锚点挂标题栏、资料卡、侧边栏卡、冲浪公仔，并用 `MutationObserver` 兜底 React 重渲染。

持久化靠两个 launchd 代理：

| 代理 | 作用 |
| --- | --- |
| `com.qoder.skin` | 每 20 秒自愈一次：Qoder 渲染进程重载后注入会消失，代理发现皮肤不在页面上就补回来 |
| `com.qoder.skin-arm` | 调试端口只能在进程启动时给，所以等 Qoder **自己退出**后用 `--remote-debugging-port=0` 重新拉起。**不杀进程** |

已经装了宝可梦桌宠的机器，`install.sh` 会发现它的宿主代理已在负责调试端口，自动跳过自己的 arm 代理。

## 目录结构

```
minion-qq2007-skin/
├── README.md
├── LICENSE
└── minion-qq2007-skin/          # skill 本体
    ├── SKILL.md
    ├── scripts/
    │   ├── install.sh           # 装运行时 + 两个 launchd 代理 + 首次注入
    │   ├── uninstall.sh         # 停代理 + 移除注入 + 清理
    │   └── arm.js               # 宿主代理：等 Qoder 退出后带调试端口重启
    └── assets/                  # 皮肤运行时整包，安装时原样复制到 ~/.qoder/skin
        ├── inject.js            # CDP 注入器
        ├── cyber-neon.css       # QQ 2007 调色板（40 个 --color-* 变量）
        ├── qq/                  # 小黄人头像 / 立绘 / 冲浪图 / 等级图标
        ├── avatar-gallery/      # 头像选择器素材库（5 个分类 / 99 张）
        ├── qqshow-assets/       # QQ 秀换装素材（20 个分类 / 1239 件）
        └── qqshow-data.json
```

## 换素材

改 `~/.qoder/skin/` 下的文件后跑 `node ~/.qoder/skin/inject.js` 立即生效：

| 文件 | 用途 | 建议 |
| --- | --- | --- |
| `qq/avatar.png` | 侧边栏头像卡 | 方形 PNG，40×40 以上 |
| `qq/qqshow.png` | 右侧 QQ 秀立绘 | 132×170 比例 |
| `qq/qq-surfing.png` | 新任务页冲浪公仔 | 需自带透明通道，显示 96×96 |
| `qq/qq-level-{star,moon,sun,crown}.png` | 资料卡等级图标 | 小图标 |
| `avatar-gallery/` | 头像选择器里的头像库 | 任意 PNG |
| `cyber-neon.css` | 整套配色 | 改 `--color-*` 变量 |

## 卸载

```bash
bash scripts/uninstall.sh          # 停代理 + 移除注入 + 删 ~/.qoder/skin
bash scripts/uninstall.sh --keep   # 同上，但保留自定义素材
```

## 已知边界

- 皮肤强制浅色 QQ 蓝配色，Qoder 处于深色模式时个别写死深色的规则可能残留。
- 依赖 Qoder 的 `data-*` 锚点（`data-layout-sidebar-content`、`h1[data-new-chat-greeting]` 等）和渲染入口 `renderer/index.html`，上游大改版后个别部件可能挂不上，需要更新 `inject.js`。
- 右侧资料卡是悬浮的，会盖住右侧面板一小块，点右上角 `»` 折叠。

## 素材版权

仓库里的图片素材（小黄人形象、QQ 秀素材）版权归各自权利人所有，**不在 MIT 许可范围内**，仅供个人学习与自用，请勿用于商业分发。代码部分（`inject.js`、`arm.js`、脚本、SKILL.md）以 MIT 许可发布。

## License

代码：MIT，见 [LICENSE](LICENSE)。
