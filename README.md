# minion-qq2007-skin

给**任意 Electron 桌面 AI 客户端**（Qoder / 千问办公 / Workbuddy / 豆包 / DeepSeek / Codex …）换上 QQ 2007 风格的小黄人皮肤 —— QQ 蓝浅色主题、顶部 QQ 标题栏、右侧可折叠的「我的资料」QQ 秀资料卡、侧边栏小黄人头像卡、新任务页冲浪小黄人。

全程 **CDP 零侵入注入**：不改 `app.asar`、不破坏代码签名、客户端升级不会失效。

> 仓库同时是一个 Skill：`minion-qq2007-skin/` 目录即 skill 本体，克隆后可直接安装。

## 效果图（以 Qoder 为例）

### 整体

![整体效果](docs/skin-overview.jpg)

QQ 蓝标题栏「QQ 2007 – Qoder」、侧边栏小黄人头像卡（昵称 + 在线状态菜单）、右侧「我的资料 / 我的形象 / 个人空间」QQ 秀资料卡（立绘、等级、蓝钻、签名）。

### 编辑我的资料

![编辑我的资料](docs/skin-profile.jpg)

昵称、在线状态、等级、身份（红钻 / 黄钻 / 蓝钻 / 紫钻 …）、个性签名，改完右侧资料卡实时更新。

### QQ 秀换装

![QQ 秀换装](docs/skin-qqshow.jpg)

20 个分类、1239 件素材的换装库，右侧实时预览；头像另有 6 个分类、102 张可选。

## 支持的平台

| 客户端 | 实测情况 |
| --- | --- |
| Qoder | 全量生效（效果图即 Qoder） |
| 千问办公 | 可注入：顶栏、资料卡、头像库、QQ 秀库都挂上；主题变量只匹配到少量，侧边栏头像卡与冲浪公仔没挂上 |
| Workbuddy / 豆包 / DeepSeek / Codex 等 | 未逐一实测。只要是 Electron、能带 `--remote-debugging-port` 启动，就会被发现并注入 |

部件靠通用锚点挂载（`aside` / `nav` / `h1[class*="greeting"]` 等），锚点对不上的部件会自动跳过，不会报错。

## 快速开始

```bash
git clone https://github.com/acelit/minion-qq2007-skin.git
cd minion-qq2007-skin/minion-qq2007-skin
node assets/hosts.js --list                         # 先看本机有哪些候选宿主
bash scripts/install.sh --host com.qoder.app.stable # 指定要换肤的客户端
```

要求：macOS、Node >= 21、目标客户端已安装并正在运行。

装完**正常退出一次客户端**，宿主代理会自动带调试端口把它拉起来，皮肤随即注入。之后每次启动都会自动带上皮肤。

## 工作原理

客户端的 Tailwind 工具类常常引用构建期混淆过的变量（`--q64287a` 这类，每版构建都会换），语义名只留在选择器里（`.bg-bg-container`、`.text-text-secondary`）。所以注入器不硬编码任何哈希，而是：

1. 扫 `~/Library/Application Support` 下各 userData 目录的 `DevToolsActivePort` / `SingletonLock`，找出带调试端口或在跑的 Electron 宿主；
2. 从 `/json` 里挑出应用主界面（本地 `index.html` 优先，远程页面兜底，新标签页和扩展页排除）；
3. 在页面里扫 `document.styleSheets`，把「语义工具类 → 混淆变量」对出来，再按 QQ 调色板覆盖；
4. 用稳定的 `data-*` 锚点挂标题栏、资料卡、侧边栏卡、冲浪公仔，并用 `MutationObserver` 兜底 React 重渲染。

持久化靠 launchd 代理：

| 代理 | 作用 |
| --- | --- |
| `com.qq2007skin.heal` | 每 20 秒自愈一次：渲染进程重载后注入会消失，代理发现皮肤不在页面上就补回来 |
| `com.qq2007skin.arm.<key>` | 调试端口只能在进程启动时给，所以等客户端**自己退出**后用 `--remote-debugging-port=0` 重新拉起。**不杀进程** |

已经装了宝可梦桌宠的机器，`install.sh` 会发现它的宿主代理已在负责调试端口，自动跳过自己的 arm 代理。

## 目录结构

```
minion-qq2007-skin/
├── README.md
├── LICENSE
├── docs/                       # 效果图
└── minion-qq2007-skin/         # skill 本体
    ├── SKILL.md
    ├── scripts/
    │   ├── install.sh          # 选宿主 + 装运行时 + 写 launchd 代理 + 首次注入
    │   ├── uninstall.sh        # 停代理 + 移除注入 + 清理（--legacy 清旧版）
    │   └── arm.js              # 宿主代理：等客户端退出后带调试端口重启
    └── assets/                 # 皮肤运行时整包，安装时原样复制到 ~/.qq2007-skin
        ├── inject.js           # CDP 注入器
        ├── hosts.js            # Electron 宿主发现（各 skill 共用同一份）
        ├── serve-assets.js     # QQ 秀素材本地 HTTP 服务（页面 CSP 不允许 file: 时用）
        ├── cyber-neon.css      # QQ 2007 调色板（40 个 --color-* 变量）
        ├── qq/                 # 小黄人头像 / 立绘 / 冲浪图 / 等级图标
        ├── avatar-gallery/     # 头像选择器素材库（6 个分类 / 102 张）
        ├── qqshow-assets/      # QQ 秀换装素材（20 个分类 / 1239 件）
        └── qqshow-data.json
```

## 换素材

改 `~/.qq2007-skin/` 下的文件后跑 `node ~/.qq2007-skin/inject.js` 立即生效：

| 文件 | 用途 | 建议 |
| --- | --- | --- |
| `qq/avatar.png` | 侧边栏头像卡 | 方形 PNG，40×40 以上 |
| `qq/qqshow.png` | 右侧 QQ 秀立绘 | 132×170 比例 |
| `qq/qq-surfing.png` | 新任务页冲浪公仔 | 需自带透明通道，显示 96×96 |
| `qq/qq-level-{star,moon,sun,crown}.png` | 资料卡等级图标 | 小图标 |
| `avatar-gallery/` | 头像选择器里的头像库 | 任意 PNG/JPG，只读一层 |
| `cyber-neon.css` | 整套配色 | 改 `--color-*` 变量 |

## 卸载

```bash
bash scripts/uninstall.sh            # 停代理 + 移除注入 + 删 ~/.qq2007-skin
bash scripts/uninstall.sh --keep     # 同上，但保留自定义素材
bash scripts/uninstall.sh --legacy   # 额外清掉旧版（com.qoder.skin* 代理 + ~/.qoder/skin）
```

## 已知边界

- 皮肤强制浅色 QQ 蓝配色，客户端处于深色模式时个别写死深色的规则可能残留。
- 主题换色依赖「语义工具类 → CSS 变量」的映射；客户端不用这类变量时，只能改到通用规则（滚动条、代码块、选区、焦点框）。
- 部件锚点是通用的，上游大改版后个别部件可能挂不上，需要更新 `inject.js`。
- 右侧资料卡是悬浮的，会盖住右侧面板一小块，点右上角 `»` 折叠。
- 效果图取自 macOS 上的 Qoder，其他客户端的界面布局不同，效果会有差异。

## 素材版权

仓库里的图片素材（小黄人形象、QQ 秀素材）版权归各自权利人所有，**不在 MIT 许可范围内**，仅供个人学习与自用，请勿用于商业分发。代码部分（`inject.js`、`hosts.js`、`arm.js`、脚本、SKILL.md）以 MIT 许可发布。

## License

代码：MIT，见 [LICENSE](LICENSE)。
