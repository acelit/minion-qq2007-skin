#!/usr/bin/env node
/**
 * QQ 2007 小黄人皮肤 · CDP 安全注入器
 *
 * 不绑定具体产品：只要是 Electron 桌面客户端、且带 CDP 调试端口启动，
 * 都能注入（Qoder / 千问办公 / Workbuddy / 豆包 / DeepSeek / Codex …）。
 *
 * 做法（零侵入，不改 app.asar，不破坏签名）：
 *   1. 扫 ~/Library/Application Support 下各 userData 目录的 DevToolsActivePort，找出所有带调试端口的宿主
 *   2. Runtime.evaluate 注入 QQ 蓝浅色主题：这类客户端的 Tailwind 工具类直接引用
 *      混淆过的 --qXXXX 变量，语义名只出现在选择器里，所以运行时扫样式表把
 *      「语义工具类 → 变量名」对出来再覆盖，不硬编码任何哈希
 *   3. 顶部 QQ 蓝标题栏 + 右侧悬浮「我的资料」QQ 秀资料卡（可折叠）
 *   4. 侧边栏顶部插入小黄人头像卡 + 搜索框（MutationObserver 兜底 React 重渲染）
 *   5. 新任务欢迎页的涂鸦插画 → 换成冲浪小黄人（rAF+Math.sin 正弦浮动）
 *
 * 用法：
 *   node inject.js                     # 注入/刷新皮肤（宿主取 hosts.json，没有则取全部带端口的）
 *   node inject.js --host QwenWorkCN   # 只对指定宿主（userData 目录名，可重复）
 *   node inject.js --hosts             # 列出本机可注入的宿主
 *   node inject.js --heal              # 自愈：皮肤不在页面上才注入（launchd 定时调用）
 *   node inject.js --remove            # 移除皮肤并刷新页面还原（同时停掉自愈）
 *
 * 渲染进程会不定时重载（插件/MCP 变更等），重载后注入全部消失，
 * 所以定时跑 --heal 补回来；--remove 会写一个 disabled 标记让 --heal 停手，
 * 删掉皮肤目录下的 disabled 即可恢复。
 *
 * 依赖：Node >= 21（内置全局 WebSocket）。macOS。宿主需已启动且带调试端口。
 *
 * 自定义素材（改完直接重跑 node inject.js 生效）：
 *   qq/avatar.png     侧边栏头像卡里的头像（建议 40×40+ 的方形 PNG）
 *   qq/qqshow.png     右侧 QQ 秀立绘（建议 132×170 比例）
 *   qq/qq-surfing.png 新任务页冲浪公仔（PNG 需自带透明通道；96×96 显示）
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const REMOVE = process.argv.includes('--remove');
const HEAL = process.argv.includes('--heal');

const SKIN_ID = 'qw-luigi-skin';           // 复用旧 id，卸载/覆盖更干净
const TITLEBAR_ID = 'qw-qq-titlebar';
const PROFILE_ID = 'qw-qq-profile';
const DOCK_ID = 'qw-qq-dock';
const SIDE_CARD_ID = 'qw-qq-sidecard';
const MASCOT_STAGE_ATTR = 'data-qq-surf-stage';   // 冲浪公仔舞台标记
const MASCOT_STYLE_ID = 'qw-qq-surf-style';       // 冲浪公仔样式表 id
const DOODLE_HIDDEN_ATTR = 'data-qq-doodle-hidden'; // 被皮肤藏起来的官方涂鸦

const { scanHosts, selectHosts, parseHostArgs, pickMainPage, httpGetJson } = require('./hosts.js');

const HOSTS_FILE = path.join(__dirname, 'hosts.json');
const DISABLED_FLAG = path.join(__dirname, 'disabled');
const CSS_FILE = path.join(__dirname, 'cyber-neon.css');
// 头像文件：用户可以直接替换 qq/avatar.png 来换成自己想要的头像
const AVATAR_FILE = path.join(__dirname, 'qq', 'avatar.png');
const QQSHOW_FILE = path.join(__dirname, 'qq', 'qqshow.png');
const LVL_STAR_FILE  = path.join(__dirname, 'qq', 'qq-level-star.png');
const LVL_MOON_FILE  = path.join(__dirname, 'qq', 'qq-level-moon.png');
const LVL_SUN_FILE   = path.join(__dirname, 'qq', 'qq-level-sun.png');
const LVL_CROWN_FILE = path.join(__dirname, 'qq', 'qq-level-crown.png');
// 新任务欢迎页公仔：冲浪 QQ，替代默认的 Rive hero canvas
const SURFING_FILE = path.join(__dirname, 'qq', 'qq-surfing.png');

// 头像选择器素材库目录（打包在 skill 内）
const AVATAR_GALLERY_DIR = path.join(__dirname, 'avatar-gallery');

// QQ 秀素材目录（打包在 skill 内）
const QQSHOW_ASSETS_DIR = path.join(__dirname, 'qqshow-assets');
const QQSHOW_DATA_FILE = path.join(__dirname, 'qqshow-data.json');

// 页面 CSP 的 img-src 不含 file:，素材只能经本地 HTTP 提供
const ASSET_PORT = 47821;
const ASSET_BASE = `http://127.0.0.1:${ASSET_PORT}`;
const ASSET_SERVE_SCRIPT = path.join(__dirname, 'serve-assets.js');
const ASSET_PID_FILE = path.join(__dirname, 'serve-assets.pid');

function assetServerAlive() {
  return new Promise((resolve) => {
    const req = http.get(`${ASSET_BASE}/`, (res) => { res.resume(); resolve(true); });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => { req.destroy(); resolve(false); });
  });
}

async function ensureAssetServer() {
  if (await assetServerAlive()) return;
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [ASSET_SERVE_SCRIPT], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await assetServerAlive()) {
      log(`QQ 秀素材服务已启动: ${ASSET_BASE}`);
      return;
    }
  }
  throw new Error(`QQ 秀素材服务启动失败: ${ASSET_BASE}`);
}

function stopAssetServer() {
  try {
    const pid = parseInt(fs.readFileSync(ASSET_PID_FILE, 'utf8'), 10);
    if (pid > 0) process.kill(pid, 'SIGTERM');
  } catch (e) {}
  try { fs.unlinkSync(ASSET_PID_FILE); } catch (e) {}
}

/**
 * 扫描头像素材库，返回 [{category, name, uri}]
 * 分类：根目录文件归入"经典"，子目录按目录名分类
 */
function loadAvatarGallery() {
  if (!fs.existsSync(AVATAR_GALLERY_DIR)) return [];
  const gallery = [];
  const entries = fs.readdirSync(AVATAR_GALLERY_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && /\.(jpe?g|png)$/i.test(entry.name)) {
      gallery.push({ category: '经典', name: entry.name, uri: toDataUri(path.join(AVATAR_GALLERY_DIR, entry.name)) });
    } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
      const subDir = path.join(AVATAR_GALLERY_DIR, entry.name);
      const files = fs.readdirSync(subDir).filter(f => /\.(jpe?g|png)$/i.test(f)).sort((a, b) => {
        const na = parseInt(a.match(/\d+/)?.[0] || '0');
        const nb = parseInt(b.match(/\d+/)?.[0] || '0');
        return na - nb;
      });
      for (const f of files) {
        gallery.push({ category: entry.name, name: f, uri: toDataUri(path.join(subDir, f)) });
      }
    }
  }
  return gallery;
}

/**
 * 加载 QQ 秀素材分类数据
 * 从打包的 qqshow-data.json 读取，重写图片路径为本地 HTTP URL
 */
function loadQQShowCategories() {
  if (!fs.existsSync(QQSHOW_DATA_FILE)) {
    log('qqshow-data.json 不存在，QQ 秀换装不可用');
    return [];
  }
  try {
    const data = JSON.parse(fs.readFileSync(QQSHOW_DATA_FILE, 'utf8'));
    // 重写路径：/assets/xxx → http://127.0.0.1:47821/xxx
    const baseUrl = ASSET_BASE;
    const rewriteImg = (obj) => {
      if (!obj) return;
      if (obj.thumbnail) obj.thumbnail = obj.thumbnail.replace(/^\/assets\//, baseUrl + '/');
      if (obj.image) obj.image = obj.image.replace(/^\/assets\//, baseUrl + '/');
    };
    for (const cat of data) {
      if (cat.thumbnail) cat.thumbnail = cat.thumbnail.replace(/^\/assets\//, baseUrl + '/');
      for (const item of cat.items) {
        rewriteImg(item);
        // 发型的前/后头发是嵌套对象，同样需要重写，否则渲染时路径失效导致头发不显示
        rewriteImg(item.frontHair);
        rewriteImg(item.backHair);
      }
    }
    return data;
  } catch (e) {
    log(`解析 qqshow-data.json 失败: ${e.message}`);
    return [];
  }
}

// 探测图片 MIME，避免把 jpg 误当 png（浏览器会拒绝渲染）
function toDataUri(p) {
  if (!fs.existsSync(p)) return '';
  var mime = 'image/png';
  var lower = p.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) mime = 'image/jpeg';
  else if (lower.endsWith('.gif')) mime = 'image/gif';
  else if (lower.endsWith('.webp')) mime = 'image/webp';
  else if (lower.endsWith('.svg')) mime = 'image/svg+xml';
  return 'data:' + mime + ';base64,' + fs.readFileSync(p).toString('base64');
}

function log(msg) {
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[${ts}] [QQ2007] ${msg}`);
}

// 从 cyber-neon.css 的 :root 块里抽出 QQ 调色板：{ 'bg-container': '#ffffff', ... }
function parsePalette(css) {
  const out = {};
  const re = /--color-([a-z0-9-]+)\s*:\s*([^;]+?)\s*!important/g;
  let m;
  while ((m = re.exec(css))) out[m[1]] = m[2].trim();
  return out;
}

// 与变量名无关的固定部分：字体、选中/焦点、滚动条、QQ 标题栏占位
const BASE_CSS = `
html {
  color-scheme: light !important;
  box-sizing: border-box !important;
  height: 100% !important;
  padding-top: 30px !important;
}
body, #root { height: 100% !important; }
body, button, input, textarea, select,
[role="button"], [role="textbox"], [contenteditable="true"] {
  font-family: "Microsoft YaHei UI", "Microsoft YaHei", "微软雅黑",
               "PingFang SC", "苹方", sans-serif !important;
}
::selection { background: #35a9ef !important; color: #ffffff !important; }
input:focus-visible, textarea:focus-visible, select:focus-visible,
button:focus-visible, a:focus-visible,
[role="button"]:focus-visible, [role="textbox"]:focus-visible {
  outline: 2px solid #ffb12b !important;
  outline-offset: 1px;
}
* { scrollbar-color: #c1c1c1 transparent; }
::-webkit-scrollbar { width: 12px; height: 12px; }
::-webkit-scrollbar-track {
  background: transparent !important;
  border: none !important;
  box-shadow: none !important;
}
::-webkit-scrollbar-thumb {
  min-height: 30px;
  background: #c1c1c1 !important;
  border-radius: 0 !important;
  border: none !important;
  box-shadow: none !important;
}
::-webkit-scrollbar-thumb:hover { background: #a8a8a8 !important; }
::-webkit-scrollbar-corner { background: transparent !important; }
pre, blockquote, table, code { border-color: #8ebfe0 !important; }
code { background: #e5f4ff !important; color: #0f568e !important; }
.loop-chrome-shell { background: #cee0ef !important; }
`;
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

if (typeof WebSocket === 'undefined') {
  log('错误: 当前 Node 缺少全局 WebSocket，请升级到 Node >= 21');
  process.exit(1);
}

// 选宿主：--host / QQSKIN_HOSTS / hosts.json 都可以；都没给就取全部带调试端口的
async function resolveHosts() {
  const live = (await scanHosts()).filter((h) => h.alive);
  const wanted = parseHostArgs(process.argv.slice(2), process.env.QQSKIN_HOSTS, HOSTS_FILE);
  const picked = selectHosts(live, wanted);
  if (!picked.length) {
    const names = live.map((h) => h.name).join(', ') || '(无)';
    throw new Error(
      `没有可注入的宿主。当前带调试端口的宿主：${names}。` +
      '用 --host <userData 目录名> 指定，或让宿主带 --remote-debugging-port 启动（见 scripts/arm.js）'
    );
  }
  return picked;
}

// 顶栏和默认签名里显示的应用名：优先用 .app 包名，退而求其次用 userData 目录名
function appLabel(host) {
  const m = host.appBin ? /\/([^/]+)\.app\/Contents\/MacOS\//.exec(host.appBin) : null;
  return m ? m[1] : host.name;
}

async function findMainPage(host, retries = 20) {
  // 这类客户端的入口页常常不声明 <title>（否则所有窗口共用同一个名字），
  // 所以按 URL 认主窗口：排除内置浏览器/devtools/data: 页，优先 workbenchScope=primary。
  for (let i = 0; i < retries; i++) {
    try {
      const targets = await httpGetJson(`http://127.0.0.1:${host.port}/json`);
      const main = pickMainPage(targets);
      if (main) return main.webSocketDebuggerUrl;
    } catch (_) { /* 启动初期 /json 可能短暂不可达，忽略后重试 */ }
    log(`[${host.name}] 等待主页面就绪... (${i + 1}/${retries})`);
    await sleep(1500);
  }
  throw new Error(`[${host.name}] 未找到应用主页面`);
}

function cdpEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const msgId = 1;
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: msgId,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true }
      }));
    };
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id === msgId) {
        ws.close();
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
    ws.onerror = (err) => reject(err);
    setTimeout(() => { ws.close(); reject(new Error('CDP 超时')); }, 10000);
  });
}

function cdpSend(wsUrl, method, params = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const msgId = 1;
    ws.onopen = () => ws.send(JSON.stringify({ id: msgId, method, params }));
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id === msgId) { ws.close(); resolve(msg.result); }
    };
    ws.onerror = (err) => reject(err);
    setTimeout(() => { ws.close(); resolve(null); }, 8000);
  });
}

// 清理脚本（移除 QQ 皮肤 + 还原被皮肤藏起来的官方涂鸦）
function cleanupExpr() {
  return `
    (function() {
      ['${SKIN_ID}','${TITLEBAR_ID}','${PROFILE_ID}','${DOCK_ID}','${SIDE_CARD_ID}',
       '${SIDE_CARD_ID}-search','${MASCOT_STYLE_ID}','qq-show-hover-css',
       'qw-luigi-pipe-style','qw-mario-deco'].forEach(function(id){
        var el = document.getElementById(id); if (el) el.remove();
      });
      document.querySelectorAll('[data-luigi-stage],[data-qq-inject],[${MASCOT_STAGE_ATTR}]').forEach(function(s){ s.remove(); });
      document.querySelectorAll('[${DOODLE_HIDDEN_ATTR}]').forEach(function(d){
        d.style.display = '';
        d.removeAttribute('${DOODLE_HIDDEN_ATTR}');
      });
      ['__qwMascotObs','__qwDecoObs','__qwQQObs','__qwSurfObs'].forEach(function(k){
        if (window[k]) { try{window[k].disconnect();}catch(e){} window[k]=null; }
      });
      if (window.__qwSurfRAF) { try { cancelAnimationFrame(window.__qwSurfRAF); } catch(e){} window.__qwSurfRAF = null; }
      if (window.__qwQQResize) { window.removeEventListener('resize', window.__qwQQResize); window.__qwQQResize=null; }
      return 'cleaned';
    })();
  `;
}

async function remove() {
  log('正在移除 QQ 皮肤...');
  fs.writeFileSync(DISABLED_FLAG, new Date().toISOString());
  stopAssetServer();
  const live = (await scanHosts()).filter((h) => h.alive);
  const wanted = parseHostArgs(process.argv.slice(2), process.env.QQSKIN_HOSTS, HOSTS_FILE);
  for (const host of selectHosts(live, wanted)) {
    try {
      const wsUrl = await findMainPage(host, 3);
      await cdpEval(wsUrl, cleanupExpr());
      await cdpSend(wsUrl, 'Page.reload', { ignoreCache: false });
      log(`[${host.name}] 已移除皮肤并刷新页面`);
    } catch (e) {
      log(`[${host.name}] 移除失败：${e.message}`);
    }
  }
  log('自愈已停（删掉 disabled 文件可恢复）。');
}

// 定时自愈：宿主没在跑、或皮肤还在页面上，就什么都不做（不写日志，避免刷屏）
async function heal() {
  if (fs.existsSync(DISABLED_FLAG)) return;
  let hosts;
  try { hosts = await resolveHosts(); } catch (_) { return; }

  let missing = false;
  for (const host of hosts) {
    let wsUrl;
    try { wsUrl = await findMainPage(host, 2); } catch (_) { continue; }
    const r = await cdpEval(wsUrl, `(function(){
      return !!(document.getElementById('${SKIN_ID}')
        && document.getElementById('${TITLEBAR_ID}')
        && document.getElementById('${DOCK_ID}'));
    })()`);
    if (r?.result?.value === true) continue;
    log(`[${host.name}] 页面已重载、皮肤丢失，重新注入`);
    missing = true;
  }
  if (missing) await main();
}

// 素材只读一次，多个宿主共用
async function prepare() {
  if (!fs.existsSync(CSS_FILE)) throw new Error(`皮肤文件不存在: ${CSS_FILE}`);
  const ctx = {
    css: fs.readFileSync(CSS_FILE, 'utf-8'),
    avatarUri: toDataUri(AVATAR_FILE),
    qqshowUri: toDataUri(QQSHOW_FILE),
    lvlStarUri: toDataUri(LVL_STAR_FILE),
    lvlMoonUri: toDataUri(LVL_MOON_FILE),
    lvlSunUri: toDataUri(LVL_SUN_FILE),
    lvlCrownUri: toDataUri(LVL_CROWN_FILE),
    surfingUri: toDataUri(SURFING_FILE),
    avatarGallery: loadAvatarGallery(),
    qqshowCategories: loadQQShowCategories()
  };

  log(`头像素材库: ${ctx.avatarGallery.length} 张`);
  if (ctx.qqshowCategories.length > 0) await ensureAssetServer();
  log(`QQ 秀素材: ${ctx.qqshowCategories.length} 分类, ${ctx.qqshowCategories.reduce((s, c) => s + c.items.length, 0)} 件`);
  return ctx;
}

async function injectInto(ctx, host) {
  const { css, avatarUri, qqshowUri, lvlStarUri, lvlMoonUri, lvlSunUri, lvlCrownUri,
          surfingUri, avatarGallery, qqshowCategories } = ctx;

  const wsUrl = await findMainPage(host);
  log(`[${host.name}] 目标: ${wsUrl}`);

  // 先清理旧残留
  await cdpEval(wsUrl, cleanupExpr());

  // 第一步：注入 CSS 令牌
  // Qoder 的 Tailwind 工具类直接引用混淆过的 --qXXXX 变量（每版构建都会换），
  // 语义名只留在选择器里（.bg-bg-container / .text-text-secondary …），
  // 所以在页面里扫样式表把「语义工具类 → 变量名」对出来，再按 QQ 蓝调色板覆盖。
  const cssCode = `
    (function() {
      var SKIN_ID = '${SKIN_ID}';
      var old = document.getElementById(SKIN_ID);
      if (old) old.remove();

      var PALETTE = ${JSON.stringify(parsePalette(css))};
      var PREFIX = /^(bg|text|border|ring|fill|stroke|outline|divide|from|to|via|shadow|accent|caret|decoration)$/;
      var map = {};

      function scan(rules) {
        for (var i = 0; i < rules.length; i++) {
          var r = rules[i];
          // 注意：Chrome 的 CSSStyleRule 也有空的 cssRules，不能用它判断是否为分组规则，
          // 否则每条样式规则都会被当成空分组跳过。
          if (r.selectorText && r.style && r.style.length) {
            var sel = r.selectorText.trim();
            if (sel.charAt(0) === '.' && !/[\\s,>+~:\\[]/.test(sel)) {
              var cls = sel.slice(1);
              var dash = cls.indexOf('-');
              if (dash > 0) {
                var prefix = cls.slice(0, dash), semantic = cls.slice(dash + 1);
                if (PREFIX.test(prefix) && (semantic in PALETTE)) {
                  var m = /var\\((--[A-Za-z0-9_-]+)/.exec(r.style.cssText || '');
                  if (m) map[m[1]] = PALETTE[semantic];
                }
              }
            }
          }
          if (r.cssRules && r.cssRules.length) scan(r.cssRules);
        }
      }
      for (var s = 0; s < document.styleSheets.length; s++) {
        try { scan(document.styleSheets[s].cssRules); } catch (e) {}
      }

      var decl = Object.keys(map).map(function(v){ return v + ':' + map[v] + ' !important;'; }).join('');
      var st = document.createElement('style');
      st.id = SKIN_ID;
      st.textContent = 'html{' + decl + '}' + ${JSON.stringify(BASE_CSS)};
      document.head.appendChild(st);
      return 'OK: vars=' + Object.keys(map).length + ', css=' + st.textContent.length + ' chars';
    })();
  `;
  const r1 = await cdpEval(wsUrl, cssCode);
  log(`[${host.name}] CSS 注入: ${JSON.stringify(r1?.result?.value || r1)}`);

  // 第二步：QQ 顶部标题栏 + 右侧 QQ 秀（挂到停靠面板，可折叠）
  const chromeCode = `
    (function() {
      var APP_NAME = ${JSON.stringify(appLabel(host))};
      var AVATAR = ${JSON.stringify(avatarUri)};
      var ASSET_BASE = ${JSON.stringify(ASSET_BASE)};
      var QQSHOW  = ${JSON.stringify(qqshowUri)};
      var LVL_STAR  = ${JSON.stringify(lvlStarUri)};
      var LVL_MOON  = ${JSON.stringify(lvlMoonUri)};
      var LVL_SUN   = ${JSON.stringify(lvlSunUri)};
      var LVL_CROWN = ${JSON.stringify(lvlCrownUri)};

      // ---------- 顶部 QQ 蓝标题栏 ----------
      (function(){
        var old = document.getElementById('${TITLEBAR_ID}'); if (old) old.remove();
        var bar = document.createElement('div');
        bar.id = '${TITLEBAR_ID}';
        bar.setAttribute('data-qq-inject','1');
        bar.style.cssText = [
          'position:fixed','top:0','left:0','right:0','height:30px','z-index:2147483000',
          'pointer-events:none','user-select:none','overflow:hidden',
          'border-bottom:1px solid #83b5ea',
          'box-shadow:inset 0 2px 3px rgba(0,26,82,.55), inset 0 -1px rgba(197,226,255,.7)',
          'background:linear-gradient(180deg,#003b91 0%,#0047ad 4%,#075fca 13%,#0d76df 30%,#188cf0 49%,#1385ea 60%,#0a70d7 76%,#045bbb 90%,#00479e 97%,#75aae5 100%)',
          'font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif'
        ].join(';');

        // 可拖拽区域：让"按住顶栏挪动窗口"恢复正常。
        // 应用被 padding-top:30px 下移，最顶 30px 归本栏所有；此前 pointer-events:none
        // 且无 -webkit-app-region，导致该区域无法拖动窗口。这里补一条拖拽条：
        //   left:70px 起（避开 macOS 左上角红黄绿交通灯按钮，与应用原生拖拽区一致）
        //   -webkit-app-region:drag + pointer-events:auto（app-region 拖拽要求可命中）
        var dragStrip = document.createElement('div');
        dragStrip.setAttribute('data-qq-inject','1');
        dragStrip.style.cssText = 'position:absolute;left:70px;top:0;right:0;height:30px;'
          + 'pointer-events:auto;-webkit-app-region:drag;';
        bar.appendChild(dragStrip);

        var title = document.createElement('div');
        title.textContent = 'QQ 2007 – ' + APP_NAME;
        title.style.cssText = 'position:absolute;left:84px;top:0;height:30px;display:flex;align-items:center;'
          + 'color:#fff;font-size:12px;font-weight:700;letter-spacing:.2px;pointer-events:none;'
          + 'text-shadow:1px 1px 2px rgba(0,28,92,.82);white-space:nowrap;';
        bar.appendChild(title);

        // 右侧仿窗口按钮（最小化/最大化/关闭），纯装饰
        var btns = document.createElement('div');
        btns.style.cssText = 'position:absolute;right:8px;top:3px;display:flex;gap:4px;'
          + 'pointer-events:none;-webkit-app-region:no-drag;';
        var specs = [
          ['#71bdff','#0b56b2','min'],   // 最小化
          ['#71bdff','#0b56b2','max'],   // 最大化
          ['#ff9675','#aa210e','close']  // 关闭
        ];
        specs.forEach(function(sp){
          var b = document.createElement('div');
          b.style.cssText = 'position:relative;width:30px;height:24px;border-radius:3px;'
            + 'background:linear-gradient(180deg,'+sp[0]+' 0%,'+sp[1]+' 100%);'
            + 'box-shadow:inset 0 1px rgba(255,255,255,.6),0 1px 0 rgba(0,38,105,.4);';
          var g = document.createElement('div');
          if (sp[2]==='min') g.style.cssText='position:absolute;left:9px;bottom:6px;width:12px;height:2px;background:#fff;';
          else if (sp[2]==='max') g.style.cssText='position:absolute;left:9px;top:6px;width:12px;height:10px;border:2px solid #fff;box-sizing:border-box;';
          else g.style.cssText='position:absolute;left:8px;top:6px;width:14px;height:12px;'
            + 'background:linear-gradient(45deg,transparent 43%,#fff 44% 56%,transparent 57%),'
            + 'linear-gradient(-45deg,transparent 43%,#fff 44% 56%,transparent 57%);';
          b.appendChild(g);
          btns.appendChild(b);
        });
        bar.appendChild(btns);
        document.body.appendChild(bar);
      })();

      // ---------- QQ 秀换装编辑器浮层 ----------
      var QQSHOW_EDITOR_ID = 'qw-qqshow-editor';
      var QQSHOW_LS_KEY = '__qq_skin_outfit';

      // 旧存档里的 file:// 素材地址在当前 CSP 下加载不了，统一改写成本地服务地址
      function fixAssetUrls(v) {
        if (!v || typeof v !== 'object') return v;
        for (var k in v) {
          if (typeof v[k] === 'string') {
            if (k === 'image' || k === 'thumbnail') {
              var marker = '/qqshow-assets/';
              var at = v[k].indexOf(marker);
              if (v[k].indexOf('file://') === 0 && at >= 0) {
                v[k] = ASSET_BASE + '/' + v[k].slice(at + marker.length);
              }
            }
          } else if (typeof v[k] === 'object') {
            fixAssetUrls(v[k]);
          }
        }
        return v;
      }

      function getStoredOutfit() {
        try { return fixAssetUrls(JSON.parse(localStorage.getItem(QQSHOW_LS_KEY) || '{}')); } catch(e) { return {}; }
      }
      function saveOutfit(outfit) {
        try { localStorage.setItem(QQSHOW_LS_KEY, JSON.stringify(outfit)); } catch(e) {}
      }

      // ---------- 草稿箱：记录未提交的换装，防止中途退出丢失 ----------
      var QQSHOW_DRAFT_KEY = '__qq_skin_outfit_draft';
      function getDraft() {
        try { var d = localStorage.getItem(QQSHOW_DRAFT_KEY); return d ? fixAssetUrls(JSON.parse(d)) : null; } catch(e) { return null; }
      }
      function saveDraft(outfit) {
        try { localStorage.setItem(QQSHOW_DRAFT_KEY, JSON.stringify(outfit)); } catch(e) {}
      }
      function clearDraft() {
        try { localStorage.removeItem(QQSHOW_DRAFT_KEY); } catch(e) {}
      }
      function outfitCount(o) { var n = 0; for (var k in o) { if (o[k] && o[k].image) n++; } return n; }
      function outfitEqual(a, b) {
        a = a || {}; b = b || {};
        var ka = []; for (var k1 in a) { if (a[k1] && a[k1].image) ka.push(k1); }
        var kb = []; for (var k2 in b) { if (b[k2] && b[k2].image) kb.push(k2); }
        if (ka.length !== kb.length) return false;
        for (var i = 0; i < ka.length; i++) {
          var k = ka[i];
          if (!b[k] || a[k].id !== b[k].id) return false;
        }
        return true;
      }

      // 分类 → 叠放层级（数值越大越靠前），对齐参考项目 qq-show 的 LAYER_ORDER
      // 关键点：发型拆成 backHair(4，在身体之后) 与 frontHair(11，盖在脸/妆容/妆发之上)
      var QQ_LAYER_ORDER = {
        'backgrounds':0,'background-decor':1,'vehicle':2,'wings':3,'backHair':4,
        'bottom':5,'hair':6,'top':7,'outfit':8,'makeup':9,'head-set':10,
        'frontHair':11,'neckwear':11,'earrings':12,'face-decor':13,'glasses':14,
        'headwear':15,'other-accessories':16,'frame':17,'text':18,'companion':19,'sparkle':20
      };
      // 依据一套装扮生成按层级排好序的图层数组 [{image, z}]，正确处理发型前后拆分
      function qqBuildLayers(outfit) {
        var arr = [];
        // 互斥（对齐参考项目）：套装盖住上装/下装；妆发造型盖住发型/妆容
        var excluded = {};
        if (outfit['outfit'])   { excluded['top'] = 1; excluded['bottom'] = 1; }
        if (outfit['head-set']) { excluded['hair'] = 1; excluded['makeup'] = 1; }
        for (var key in outfit) {
          if (excluded[key]) continue;
          var item = outfit[key];
          if (!item) continue;
          if (key === 'hair' && (item.frontHair || item.backHair)) {
            // 后头发：垫在身体之后
            if (item.backHair && item.backHair.image) {
              arr.push({ image:item.backHair.image, z:QQ_LAYER_ORDER.backHair });
            }
            // 前头发（刘海）：盖在脸/妆容/妆发之上
            var fh = item.frontHair || item;
            if (fh && fh.image) arr.push({ image:fh.image, z:QQ_LAYER_ORDER.frontHair });
          } else if (item.image) {
            var z = QQ_LAYER_ORDER[key];
            if (z === undefined) z = (typeof item.layer === 'number') ? item.layer : 0;
            arr.push({ image:item.image, z:z });
          }
        }
        arr.sort(function(a,b){ return a.z - b.z; });
        return arr;
      }

      // 渲染层叠预览（按 QQ_LAYER_ORDER 叠放，正确处理发型前后层）
      function renderPreview(container, outfit) {
        container.innerHTML = '';
        var layers = qqBuildLayers(outfit);
        for (var i=0; i<layers.length; i++) {
          var img = document.createElement('img');
          img.src = layers[i].image;
          img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;z-index:'+layers[i].z+';';
          img.draggable = false;
          container.appendChild(img);
        }
        if (layers.length === 0) {
          container.innerHTML = '<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#88a3b8;font-size:12px;">点击左侧素材开始换装</div>';
        }
      }

      // 更新右侧面板的 QQ 秀显示
      function updatePanelQQShow() {
        var outfit = getStoredOutfit();
        var target = document.querySelector('#${PROFILE_ID} .qq-show-clickable > div:first-child');
        if (!target) return;
        if (Object.keys(outfit).length === 0) {
          target.style.background = 'url(\\''+QQSHOW+'\\') center/contain no-repeat';
          target.innerHTML = '';
          return;
        }
        target.style.background = 'none';
        target.innerHTML = '';
        target.style.position = 'relative';
        var layers = qqBuildLayers(outfit);
        for (var i=0; i<layers.length; i++) {
          var img = document.createElement('img');
          img.src = layers[i].image;
          img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;z-index:'+layers[i].z+';';
          img.draggable = false;
          target.appendChild(img);
        }
      }

      function openQQShowEditor(panelCard) {
        var existing = document.getElementById(QQSHOW_EDITOR_ID);
        if (existing) { existing.remove(); return; }
        var categories = window.__qqShowCategories;
        if (!categories || categories.length === 0) return;

        // 恢复上次存档
        var outfit = getStoredOutfit();

        // 草稿箱：每次改动即时写入草稿，供中途退出后恢复
        var draftBar = null;
        function markDirty() {
          saveDraft(outfit);
          if (draftBar) draftBar.style.display = 'none';
        }
        var pendingDraft = getDraft();

        // 创建全屏遮罩 + 编辑器面板
        var overlay = document.createElement('div');
        overlay.id = QQSHOW_EDITOR_ID;
        overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,20,50,.55);'
          + 'display:flex;align-items:center;justify-content:center;';

        var panel = document.createElement('div');
        panel.style.cssText = 'width:720px;height:540px;background:linear-gradient(180deg,#eef6ff,#fff);'
          + 'border:2px solid #5eaadd;border-radius:10px;overflow:hidden;display:flex;flex-direction:column;'
          + 'box-shadow:0 12px 48px rgba(22,89,139,.3);font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;';

        // 标题栏
        var header = document.createElement('div');
        header.style.cssText = 'padding:10px 16px;background:linear-gradient(180deg,#3f9ede,#2b7dbe);'
          + 'color:#fff;font-size:14px;font-weight:700;display:flex;align-items:center;justify-content:space-between;flex-shrink:0;';
        header.innerHTML = '<span>QQ 秀 · 我的形象</span>';
        var closeBtn = document.createElement('span');
        closeBtn.textContent = '\\u2715';
        closeBtn.style.cssText = 'cursor:pointer;font-size:18px;opacity:.8;';
        closeBtn.onclick = function(){ overlay.remove(); };
        header.appendChild(closeBtn);
        panel.appendChild(header);

        // ---------- 草稿恢复提示条 ----------
        draftBar = document.createElement('div');
        draftBar.style.cssText = 'display:none;align-items:center;gap:10px;padding:8px 14px;'
          + 'background:linear-gradient(180deg,#fff7e0,#ffefc2);border-bottom:1px solid #e6c667;'
          + 'color:#8a5a00;font-size:12px;flex-shrink:0;';
        panel.appendChild(draftBar);
        if (pendingDraft && outfitCount(pendingDraft) > 0 && !outfitEqual(pendingDraft, outfit)) {
          var draftMsg = document.createElement('span');
          draftMsg.style.cssText = 'flex:1;';
          draftMsg.innerHTML = '检测到上次未完成的草稿（<b>' + outfitCount(pendingDraft) + '</b> 件装扮），是否恢复？';
          var restoreBtn = document.createElement('button');
          restoreBtn.textContent = '恢复草稿';
          restoreBtn.style.cssText = 'padding:4px 12px;border:none;border-radius:4px;background:linear-gradient(180deg,#f0a92b,#d98a0a);color:#fff;cursor:pointer;font-size:12px;font-weight:700;';
          restoreBtn.onclick = function(){
            outfit = JSON.parse(JSON.stringify(pendingDraft));
            renderPreview(previewBox, outfit);
            updateSelection();
            draftBar.style.display = 'none';
          };
          var ignoreBtn = document.createElement('button');
          ignoreBtn.textContent = '忽略';
          ignoreBtn.style.cssText = 'padding:4px 12px;border:1px solid #d9b45a;border-radius:4px;background:#fff;color:#8a5a00;cursor:pointer;font-size:12px;';
          ignoreBtn.onclick = function(){ clearDraft(); draftBar.style.display = 'none'; };
          draftBar.appendChild(draftMsg);
          draftBar.appendChild(restoreBtn);
          draftBar.appendChild(ignoreBtn);
          draftBar.style.display = 'flex';
        }

        // 主体区域：左 分类 / 中 素材网格 / 右 预览
        var body = document.createElement('div');
        body.style.cssText = 'flex:1;display:flex;overflow:hidden;';

        // 左侧分类列表
        var catList = document.createElement('div');
        catList.style.cssText = 'width:90px;flex-shrink:0;overflow-y:auto;background:#f4f9ff;border-right:1px solid #d0e4f3;padding:6px 0;';

        // 中间素材网格
        var gridWrap = document.createElement('div');
        gridWrap.style.cssText = 'flex:1;overflow-y:auto;padding:10px;';

        // 右侧预览
        var previewWrap = document.createElement('div');
        previewWrap.style.cssText = 'width:180px;flex-shrink:0;border-left:1px solid #d0e4f3;display:flex;flex-direction:column;align-items:center;padding:12px 8px;background:#fafcff;';
        var previewBox = document.createElement('div');
        previewBox.style.cssText = 'width:140px;height:226px;position:relative;border:1px solid #b8d0e5;border-radius:6px;background:#fff;overflow:hidden;';
        previewWrap.appendChild(previewBox);

        // 预览下方操作按钮
        var btnRow = document.createElement('div');
        btnRow.style.cssText = 'margin-top:12px;display:flex;flex-direction:column;gap:6px;width:100%;';

        var resetBtn = document.createElement('button');
        resetBtn.textContent = '重置';
        resetBtn.style.cssText = 'padding:6px 0;border:1px solid #b8d0e5;border-radius:4px;background:#fff;color:#2b7dbe;cursor:pointer;font-size:12px;';
        resetBtn.onclick = function(){ outfit = {}; renderPreview(previewBox, outfit); updateSelection(); markDirty(); };

        var doneBtn = document.createElement('button');
        doneBtn.textContent = '\\u2714 完成';
        doneBtn.style.cssText = 'padding:8px 0;border:none;border-radius:4px;background:linear-gradient(180deg,#3f9ede,#2b7dbe);color:#fff;cursor:pointer;font-size:13px;font-weight:700;';
        doneBtn.onclick = function(){
          saveOutfit(outfit);
          clearDraft();           // 已提交，草稿作废
          updatePanelQQShow();
          overlay.remove();
        };
        btnRow.appendChild(resetBtn);
        btnRow.appendChild(doneBtn);
        previewWrap.appendChild(btnRow);

        body.appendChild(catList);
        body.appendChild(gridWrap);
        body.appendChild(previewWrap);
        panel.appendChild(body);
        overlay.appendChild(panel);

        // 渲染分类列表
        var activeCat = null;
        function showCategory(cat) {
          activeCat = cat;
          gridWrap.innerHTML = '';
          var grid = document.createElement('div');
          grid.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:8px;';
          for (var j=0; j<cat.items.length; j++) {
            (function(item){
              var cell = document.createElement('div');
              var isSelected = outfit[cat.id] && outfit[cat.id].id === item.id;
              cell.style.cssText = 'width:100%;aspect-ratio:1;border:2px solid '+(isSelected?'#087fd1':'#d0e4f3')+';border-radius:4px;cursor:pointer;'
                + 'background:#fff url(\\''+item.thumbnail+'\\') center/contain no-repeat;'
                + 'transition:border-color .15s,transform .15s;';
              cell.title = item.name;
              cell.addEventListener('mouseenter', function(){ if(!isSelected) cell.style.borderColor='#5eaadd'; cell.style.transform='scale(1.05)'; });
              cell.addEventListener('mouseleave', function(){ cell.style.borderColor=isSelected?'#087fd1':'#d0e4f3'; cell.style.transform='scale(1)'; });
              cell.addEventListener('click', function(){
                if (outfit[cat.id] && outfit[cat.id].id === item.id) {
                  // 取消选择
                  delete outfit[cat.id];
                } else {
                  outfit[cat.id] = item;
                  // 互斥逻辑（对齐参考项目 qq-show handleItemSelect）
                  // 套装 vs 上装/下装
                  if (cat.id === 'outfit') { delete outfit.top; delete outfit.bottom; }
                  else if (cat.id === 'top' || cat.id === 'bottom') { delete outfit.outfit; }
                  // 妆发造型 vs 发型/妆容
                  if (cat.id === 'head-set') { delete outfit.hair; delete outfit.makeup; }
                  else if (cat.id === 'hair' || cat.id === 'makeup') { delete outfit['head-set']; }
                }
                markDirty();       // 每次改动都存草稿
                renderPreview(previewBox, outfit);
                showCategory(cat); // 刷新选中态
              });
              grid.appendChild(cell);
            })(cat.items[j]);
          }
          gridWrap.appendChild(grid);
          // 更新分类选中态
          updateCatSelection();
        }

        function updateCatSelection() {
          var btns = catList.children;
          for (var i=0; i<btns.length; i++) {
            var isActive = btns[i].dataset.catId === (activeCat ? activeCat.id : '');
            btns[i].style.background = isActive ? '#fff' : 'transparent';
            btns[i].style.fontWeight = isActive ? '700' : '400';
            btns[i].style.borderRight = isActive ? '3px solid #087fd1' : '3px solid transparent';
          }
        }

        function updateSelection() {
          if (activeCat) showCategory(activeCat);
        }

        // 分类列表保持数据里的策展顺序（对齐参考项目 qq-show），不按叠放层级排序
        var sortedCats = categories.slice();
        for (var ci=0; ci<sortedCats.length; ci++) {
          (function(cat){
            var btn = document.createElement('div');
            btn.dataset.catId = cat.id;
            btn.textContent = cat.name;
            btn.style.cssText = 'padding:8px 8px;font-size:11px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
              + 'color:#2b7dbe;border-right:3px solid transparent;transition:background .15s;';
            btn.addEventListener('click', function(){ showCategory(cat); });
            catList.appendChild(btn);
          })(sortedCats[ci]);
        }

        document.body.appendChild(overlay);

        // 初始展示第一个分类
        if (sortedCats.length > 0) showCategory(sortedCats[0]);
        renderPreview(previewBox, outfit);

        // ESC 关闭
        function onKey(ev){ if(ev.key==='Escape'){ overlay.remove(); document.removeEventListener('keydown',onKey); } }
        document.addEventListener('keydown', onKey);
        // 点击遮罩外关闭
        overlay.addEventListener('click', function(ev){ if(ev.target===overlay) overlay.remove(); });
      }

      // 页面加载时恢复已保存的 QQ 秀
      setTimeout(function(){ updatePanelQQShow(); }, 200);

      // ---------- QQ 秀 · 挂载到右侧停靠面板，可折叠 ----------
      // 生成"等级图标"HTML：QQ 经典换算 1 星=1 级, 1 月=4 级, 1 太阳=16 级, 1 皇冠=64 级
      // 图标自左向右横向排列（皇冠→太阳→月亮→星星，由高到低）
      function levelIconsHtml(lv) {
        var crowns = Math.floor(lv / 64); lv -= crowns * 64;
        var suns   = Math.floor(lv / 16); lv -= suns   * 16;
        var moons  = Math.floor(lv / 4);  lv -= moons  * 4;
        var stars  = lv;
        var out = '';
        function push(src, n){
          for (var i=0;i<n;i++) out += '<img src="'+src+'" style="width:12px;height:12px;display:inline-block;flex:0 0 auto;image-rendering:pixelated;" />';
        }
        push(LVL_CROWN, crowns); push(LVL_SUN, suns); push(LVL_MOON, moons); push(LVL_STAR, stars);
        return '<span style="display:inline-flex;flex-direction:row;direction:ltr;align-items:center;gap:1px;'
          + 'white-space:nowrap;vertical-align:-2px;">' + out + '</span>';
      }

      // ---------- 个人资料：昵称 / 状态 / 等级 / 身份 / 签名（可编辑，持久化） ----------
      // QQ 2007 经典在线状态
      var QQ_STATUSES = [
        { key:'online',    label:'我在线上', color:'#2c9b13', dot:'\\u25cf' },
        { key:'qme',       label:'Q我吧',    color:'#e8342a', dot:'\\u25cf' },
        { key:'away',      label:'离开',     color:'#f0a020', dot:'\\u25cf' },
        { key:'busy',      label:'忙碌',     color:'#e0642a', dot:'\\u25cf' },
        { key:'dnd',       label:'请勿打扰', color:'#d02020', dot:'\\u2298' },
        { key:'invisible', label:'隐身',     color:'#9aa6ad', dot:'\\u25cf' },
        { key:'offline',   label:'离线',     color:'#9aa6ad', dot:'\\u25cb' }
      ];
      // QQ 各类身份钻石（2007 时期），shape: crown=QQ会员皇冠, gem=钻石
      var QQ_IDENTITIES = [
        { key:'vip',    label:'QQ会员', color:'#e8342a', desc:'会员特权', shape:'crown' },
        { key:'red',    label:'红钻',   color:'#e0343a', desc:'QQ秀',     shape:'gem' },
        { key:'yellow', label:'黄钻',   color:'#f0a92b', desc:'QQ空间',   shape:'gem' },
        { key:'green',  label:'绿钻',   color:'#2fae4e', desc:'QQ音乐',   shape:'gem' },
        { key:'blue',   label:'蓝钻',   color:'#2f8fd8', desc:'QQ游戏',   shape:'gem' },
        { key:'purple', label:'紫钻',   color:'#8a5ad0', desc:'炫舞/飞车', shape:'gem' },
        { key:'pink',   label:'粉钻',   color:'#e86aa8', desc:'QQ宠物',   shape:'gem' }
      ];
      // 生成身份图标（内联 SVG，随身份颜色着色）
      function identityIconSvg(color, shape) {
        if (shape === 'crown') {
          return '<svg width="13" height="13" viewBox="0 0 24 24" style="vertical-align:-2px;flex:0 0 auto;">'
            + '<path d="M3 9 L7 14 L12 6 L17 14 L21 9 L19.5 19 L4.5 19 Z" fill="'+color+'" stroke="rgba(0,0,0,.32)" stroke-width="1" stroke-linejoin="round"/>'
            + '<rect x="4.5" y="18" width="15" height="3" rx="1" fill="'+color+'" stroke="rgba(0,0,0,.28)" stroke-width="0.5"/>'
            + '<path d="M3 9 L7 14 L12 6 L17 14 L21 9 Z" fill="#ffffff" opacity="0.3"/>'
            + '<circle cx="3" cy="9" r="1.7" fill="'+color+'" stroke="rgba(0,0,0,.25)" stroke-width="0.5"/>'
            + '<circle cx="21" cy="9" r="1.7" fill="'+color+'" stroke="rgba(0,0,0,.25)" stroke-width="0.5"/>'
            + '<circle cx="12" cy="5" r="1.9" fill="'+color+'" stroke="rgba(0,0,0,.25)" stroke-width="0.5"/>'
            + '</svg>';
        }
        // 钻石/宝石
        return '<svg width="13" height="13" viewBox="0 0 24 24" style="vertical-align:-2px;flex:0 0 auto;">'
          + '<polygon points="8,3 16,3 21,9 12,21 3,9" fill="'+color+'" stroke="rgba(0,0,0,.3)" stroke-width="1" stroke-linejoin="round"/>'
          + '<polygon points="8,3 16,3 21,9 3,9" fill="#ffffff" opacity="0.34"/>'
          + '<line x1="3" y1="9" x2="21" y2="9" stroke="#ffffff" stroke-width="0.8" opacity="0.65"/>'
          + '<line x1="8" y1="3" x2="12" y2="9" stroke="#ffffff" stroke-width="0.7" opacity="0.55"/>'
          + '<line x1="16" y1="3" x2="12" y2="9" stroke="#ffffff" stroke-width="0.7" opacity="0.55"/>'
          + '<line x1="12" y1="9" x2="12" y2="21" stroke="#ffffff" stroke-width="0.6" opacity="0.35"/>'
          + '<line x1="3" y1="9" x2="12" y2="21" stroke="rgba(0,0,0,.16)" stroke-width="0.6"/>'
          + '<line x1="21" y1="9" x2="12" y2="21" stroke="rgba(0,0,0,.16)" stroke-width="0.6"/>'
          + '</svg>';
      }
      function findIdentity(key) {
        for (var i=0;i<QQ_IDENTITIES.length;i++) if (QQ_IDENTITIES[i].key===key) return QQ_IDENTITIES[i];
        return null;
      }
      var QQ_PROFILE_KEY = '__qq_skin_profile';
      function getProfile() {
        var def = { nick:'小Q', status:'online', level:16, identities:['blue'], sign:'与 ' + APP_NAME + ' 一起干活 \\u2728' };
        try {
          var p = JSON.parse(localStorage.getItem(QQ_PROFILE_KEY) || '{}');
          for (var k in p) { if (p[k] !== undefined && p[k] !== null) def[k] = p[k]; }
          if (!(def.identities instanceof Array)) def.identities = [];
          def.level = Math.max(0, Math.min(256, parseInt(def.level, 10) || 0));
          return def;
        } catch(e) { return def; }
      }
      function saveProfile(p) { try { localStorage.setItem(QQ_PROFILE_KEY, JSON.stringify(p)); } catch(e){} }
      function findStatus(key) {
        for (var i=0;i<QQ_STATUSES.length;i++) if (QQ_STATUSES[i].key===key) return QQ_STATUSES[i];
        return QQ_STATUSES[0];
      }
      function escapeHtml(s) {
        return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;')
          .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      }
      function identityBadgesHtml(keys) {
        keys = keys || [];
        if (!keys.length) return '<span style="color:#8ba3b8;">无</span>';
        var out = '';
        for (var i=0;i<keys.length;i++) {
          var it = findIdentity(keys[i]);
          if (!it) continue;
          out += '<span title="'+it.label+' · '+it.desc+'" style="display:inline-flex;align-items:center;gap:3px;'
            + 'margin:0 4px 3px 0;padding:1px 7px 1px 4px;border-radius:10px;font-size:11px;line-height:16px;'
            + 'color:'+it.color+';background:#fff;border:1px solid '+it.color+';box-shadow:0 1px 1px rgba(0,0,0,.08);">'
            + identityIconSvg(it.color, it.shape)
            + '<b style="font-weight:600;">'+it.label+'</b></span>';
        }
        return out;
      }
      // 依据资料生成"个人空间"表格（各值单元格可点击编辑）
      function buildSpaceHtml(p) {
        var st = findStatus(p.status);
        var lv = p.level | 0;
        var levelCell = (lv > 0)
          ? levelIconsHtml(lv) + ' <span style="color:#124f89;font-weight:700;">Lv.'+lv+'</span>'
          : '<span style="color:#8ba3b8;">Lv.0（无）</span>';
        return '<table style="width:100%;border-collapse:collapse;font-size:12px;line-height:1.7;">'
          + '<tr><td style="color:#5c7892;width:52px;">昵称</td>'
          +     '<td data-pf="nick" class="qq-pf-cell" style="color:#124f89;font-weight:700;cursor:pointer;" title="点击修改">'+escapeHtml(p.nick)+'</td></tr>'
          + '<tr><td style="color:#5c7892;">状态</td>'
          +     '<td data-pf="status" class="qq-pf-cell" style="color:'+st.color+';cursor:pointer;" title="点击修改">'+st.dot+' '+st.label+'</td></tr>'
          + '<tr><td style="color:#5c7892;">等级</td>'
          +     '<td data-pf="level" class="qq-pf-cell" style="cursor:pointer;" title="点击修改">'+levelCell+'</td></tr>'
          + '<tr><td style="color:#5c7892;">身份</td>'
          +     '<td data-pf="identities" class="qq-pf-cell" style="cursor:pointer;" title="点击修改">'+identityBadgesHtml(p.identities)+'</td></tr>'
          + '<tr><td style="color:#5c7892;vertical-align:top;">签名</td>'
          +     '<td data-pf="sign" class="qq-pf-cell" style="color:#426b8d;cursor:pointer;word-break:break-all;" title="点击修改">'+escapeHtml(p.sign)+'</td></tr>'
          + '</table>';
      }

      // ---------- 资料编辑浮层 ----------
      function openProfileEditor(focusField, onSave) {
        var existing = document.getElementById('qw-qq-profile-editor');
        if (existing) existing.remove();
        var p = getProfile();

        var overlay = document.createElement('div');
        overlay.id = 'qw-qq-profile-editor';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:rgba(10,40,70,.35);'
          + 'display:flex;align-items:center;justify-content:center;';
        overlay.addEventListener('click', function(e){ if (e.target === overlay) overlay.remove(); });

        var panel = document.createElement('div');
        panel.style.cssText = 'width:380px;max-height:88vh;overflow:auto;background:linear-gradient(180deg,#eef6ff,#fff);'
          + 'border:2px solid #5eaadd;border-radius:10px;box-shadow:0 12px 48px rgba(22,89,139,.3);'
          + 'font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;font-size:12px;color:#153656;';

        var head = document.createElement('div');
        head.style.cssText = 'padding:10px 16px;background:linear-gradient(180deg,#3f9ede,#2b7dbe);color:#fff;'
          + 'font-size:14px;font-weight:700;display:flex;align-items:center;justify-content:space-between;';
        head.innerHTML = '<span>编辑我的资料</span>';
        var x = document.createElement('span');
        x.textContent = '\\u2715';
        x.style.cssText = 'cursor:pointer;font-size:18px;opacity:.85;';
        x.onclick = function(){ overlay.remove(); };
        head.appendChild(x);
        panel.appendChild(head);

        var form = document.createElement('div');
        form.style.cssText = 'padding:16px;display:flex;flex-direction:column;gap:12px;';

        function rowLabel(t) {
          var l = document.createElement('div');
          l.textContent = t;
          l.style.cssText = 'color:#5c7892;font-weight:700;margin-bottom:5px;';
          return l;
        }
        var inputCss = 'width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #b8d0e5;'
          + 'border-radius:4px;font-size:12px;color:#153656;background:#fff;outline:none;';

        // 昵称
        var rNick = document.createElement('div');
        rNick.appendChild(rowLabel('昵称'));
        var nickInput = document.createElement('input');
        nickInput.type = 'text'; nickInput.maxLength = 24; nickInput.value = p.nick;
        nickInput.style.cssText = inputCss;
        rNick.appendChild(nickInput);
        form.appendChild(rNick);

        // 状态
        var rStat = document.createElement('div');
        rStat.appendChild(rowLabel('状态'));
        var statSel = document.createElement('select');
        statSel.style.cssText = inputCss + 'cursor:pointer;';
        for (var i=0;i<QQ_STATUSES.length;i++) {
          var o = document.createElement('option');
          o.value = QQ_STATUSES[i].key;
          o.textContent = QQ_STATUSES[i].dot + ' ' + QQ_STATUSES[i].label;
          if (QQ_STATUSES[i].key === p.status) o.selected = true;
          statSel.appendChild(o);
        }
        rStat.appendChild(statSel);
        form.appendChild(rStat);

        // 等级
        var rLv = document.createElement('div');
        rLv.appendChild(rowLabel('等级（0=无，1星=1级，4星=1月，4月=1太阳，4太阳=1皇冠）'));
        var lvWrap = document.createElement('div');
        lvWrap.style.cssText = 'display:flex;align-items:center;gap:10px;';
        var lvInput = document.createElement('input');
        lvInput.type = 'number'; lvInput.min = 0; lvInput.max = 256; lvInput.value = p.level;
        lvInput.style.cssText = inputCss + 'width:90px;';
        var lvPrev = document.createElement('div');
        lvPrev.style.cssText = 'flex:1;min-height:18px;';
        function refreshLvPrev() {
          var v = Math.max(0, Math.min(256, parseInt(lvInput.value, 10) || 0));
          lvPrev.innerHTML = (v > 0)
            ? levelIconsHtml(v) + ' <span style="color:#124f89;font-weight:700;">Lv.'+v+'</span>'
            : '<span style="color:#8ba3b8;">Lv.0（无图标）</span>';
        }
        lvInput.addEventListener('input', refreshLvPrev);
        refreshLvPrev();
        lvWrap.appendChild(lvInput);
        lvWrap.appendChild(lvPrev);
        rLv.appendChild(lvWrap);
        form.appendChild(rLv);

        // 身份（多选）
        var rId = document.createElement('div');
        rId.appendChild(rowLabel('身份（可多选）'));
        var idWrap = document.createElement('div');
        idWrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
        var idChecks = [];
        for (var m=0;m<QQ_IDENTITIES.length;m++) {
          (function(it){
            var checked = p.identities.indexOf(it.key) >= 0;
            var chip = document.createElement('label');
            chip.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:3px 9px;border-radius:12px;'
              + 'cursor:pointer;font-size:11px;user-select:none;background:#fff;color:'+it.color+';border:1px solid '+it.color+';';
            var cb = document.createElement('input');
            cb.type = 'checkbox'; cb.checked = checked; cb.value = it.key;
            cb.style.cssText = 'margin:0;';
            function paint(){
              if (cb.checked) { chip.style.boxShadow = '0 0 0 2px ' + it.color + '55'; chip.style.fontWeight = '700'; }
              else { chip.style.boxShadow = 'none'; chip.style.fontWeight = '400'; }
            }
            cb.addEventListener('change', paint);
            var iconSpan = document.createElement('span');
            iconSpan.style.cssText = 'display:inline-flex;';
            iconSpan.innerHTML = identityIconSvg(it.color, it.shape);
            var txt = document.createElement('span');
            txt.textContent = it.label + '·' + it.desc;
            chip.appendChild(cb);
            chip.appendChild(iconSpan);
            chip.appendChild(txt);
            paint();
            idWrap.appendChild(chip);
            idChecks.push(cb);
          })(QQ_IDENTITIES[m]);
        }
        rId.appendChild(idWrap);
        form.appendChild(rId);

        // 签名
        var rSign = document.createElement('div');
        rSign.appendChild(rowLabel('个性签名'));
        var signInput = document.createElement('textarea');
        signInput.maxLength = 80; signInput.rows = 2; signInput.value = p.sign;
        signInput.style.cssText = inputCss + 'resize:none;line-height:1.5;';
        rSign.appendChild(signInput);
        form.appendChild(rSign);

        // 按钮
        var btnBar = document.createElement('div');
        btnBar.style.cssText = 'display:flex;justify-content:flex-end;gap:10px;margin-top:4px;';
        var cancelBtn = document.createElement('button');
        cancelBtn.textContent = '取消';
        cancelBtn.style.cssText = 'padding:6px 16px;border:1px solid #b8d0e5;border-radius:4px;background:#fff;color:#5c7892;cursor:pointer;font-size:12px;';
        cancelBtn.onclick = function(){ overlay.remove(); };
        var saveBtn = document.createElement('button');
        saveBtn.textContent = '保存';
        saveBtn.style.cssText = 'padding:6px 18px;border:none;border-radius:4px;background:linear-gradient(180deg,#3f9ede,#2b7dbe);color:#fff;cursor:pointer;font-size:12px;font-weight:700;';
        saveBtn.onclick = function(){
          var ids = [];
          for (var q=0;q<idChecks.length;q++) if (idChecks[q].checked) ids.push(idChecks[q].value);
          var np = {
            nick: (nickInput.value || '').trim() || '小Q',
            status: statSel.value,
            level: Math.max(0, Math.min(256, parseInt(lvInput.value, 10) || 0)),
            identities: ids,
            sign: (signInput.value || '').trim()
          };
          saveProfile(np);
          overlay.remove();
          if (typeof onSave === 'function') onSave(np);
        };
        btnBar.appendChild(cancelBtn);
        btnBar.appendChild(saveBtn);
        form.appendChild(btnBar);

        panel.appendChild(form);
        overlay.appendChild(panel);
        document.body.appendChild(overlay);

        // 聚焦被点击的字段
        setTimeout(function(){
          if (focusField === 'nick') { nickInput.focus(); nickInput.select(); }
          else if (focusField === 'status') statSel.focus();
          else if (focusField === 'level') { lvInput.focus(); lvInput.select(); }
          else if (focusField === 'sign') { signInput.focus(); signInput.select(); }
        }, 30);
      }

      // 资料卡宽度跟随 Qoder 右侧状态栏，并与其右边缘对齐
      function syncDockWidth() {
        var dock = document.getElementById('${DOCK_ID}');
        if (!dock) return;
        var best = null;
        var els = document.querySelectorAll('div,section,aside');
        for (var i = 0; i < els.length; i++) {
          var el = els[i];
          if (el.id && el.id.indexOf('qw-') === 0) continue;
          if (el.getAttribute('data-qq-inject')) continue;
          var rc = el.getBoundingClientRect();
          if (rc.width < 180 || rc.width > 720) continue;
          if (rc.height < window.innerHeight * 0.6) continue;
          if (window.innerWidth - rc.right > 24) continue;
          if (!best || rc.width > best.width) best = rc;
        }
        dock.style.width = Math.round(best ? best.width : 280) + 'px';
        dock.style.right = (best ? Math.max(0, Math.round(window.innerWidth - best.right)) : 8) + 'px';
      }

      function buildQQShow() {
        // Qoder 没有固定的右侧停靠面板，资料卡挂在窗口右上角的悬浮容器里，
        // 容器自带头部开关，收起后只剩一条 20px 的 QQ 蓝标签。
        var dock = document.getElementById('${DOCK_ID}');
        if (!dock) {
          dock = document.createElement('div');
          dock.id = '${DOCK_ID}';
          dock.setAttribute('data-qq-inject','1');
          dock.style.cssText = 'position:fixed;top:36px;right:8px;width:188px;z-index:2147482000;'
            + 'box-sizing:border-box;font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;';

          var bar = document.createElement('div');
          bar.style.cssText = 'height:20px;display:flex;align-items:center;padding:0 6px;color:#fff;font-size:12px;'
            + 'font-weight:700;cursor:pointer;user-select:none;letter-spacing:.3px;'
            + 'background:linear-gradient(180deg,#7ab8e8 0%,#3f8ed3 45%,#2f7fc3 55%,#4c9bd8 100%);'
            + 'border:1px solid #2668a8;border-bottom:none;'
            + 'text-shadow:0 1px 1px rgba(0,40,90,.55);';
          var label = document.createElement('span');
          label.textContent = '我的资料';
          var tog = document.createElement('span');
          tog.style.cssText = 'margin-left:auto;font-family:Consolas,monospace;';
          bar.appendChild(label);
          bar.appendChild(tog);

          var body = document.createElement('div');
          body.style.cssText = 'max-height:calc(100vh - 60px);overflow-y:auto;'
            + 'border:1px solid #7db6dd;border-top:none;background:#fff;';

          var collapsed = false;
          try { collapsed = (localStorage.getItem('qwQQDockCollapsed') === '1'); } catch(e){}
          var apply = function(){
            body.style.display = collapsed ? 'none' : 'block';
            tog.textContent = collapsed ? '\\u00ab' : '\\u00bb';
          };
          apply();
          bar.addEventListener('click', function(){
            collapsed = !collapsed;
            try { localStorage.setItem('qwQQDockCollapsed', collapsed ? '1' : '0'); } catch(e){}
            apply();
          });

          dock.appendChild(bar);
          dock.appendChild(body);
          document.body.appendChild(dock);
        }
        syncDockWidth();
        var dockBody = dock.lastElementChild;
        var existing = document.getElementById('${PROFILE_ID}');
        if (existing && dockBody.contains(existing)) return 0;
        if (existing) existing.remove();

        var expanded = true;
        try { expanded = (localStorage.getItem('qwQQShowExpanded') !== '0'); } catch(e){}

        // 外容器：撑满悬浮面板宽度，高度由内容决定
        var card = document.createElement('div');
        card.id = '${PROFILE_ID}';
        card.setAttribute('data-qq-inject','1');
        card.style.cssText = 'margin:0 0 6px;width:100%;box-sizing:border-box;'
          + 'font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;'
          + 'font-size:12px;color:#153656;user-select:none;';

        // —— 节 1：我的形象（QQ 秀立绘） ——
        function panelShell(headerText, bodyHtml, initExpanded, bodyPad) {
          var wrap = document.createElement('div');
          wrap.style.cssText = 'margin:0 0 4px;width:100%;box-sizing:border-box;'
            + 'border-top:1px solid #7db6dd;border-bottom:1px solid #7db6dd;overflow:hidden;'
            + 'background:#fff;';
          var head = document.createElement('div');
          head.style.cssText = 'height:22px;display:flex;align-items:center;padding:0 6px 0 8px;color:#fff;font-weight:700;'
            + 'background:linear-gradient(180deg,#7ab8e8 0%,#3f8ed3 45%,#2f7fc3 55%,#4c9bd8 100%);'
            + 'border-bottom:1px solid #2668a8;cursor:pointer;'
            + 'text-shadow:0 1px 1px rgba(0,40,90,.55);letter-spacing:.3px;';
          head.innerHTML = '<span>'+headerText+'</span>'
            + '<span data-qq-toggle style="margin-left:auto;font-size:12px;opacity:.9;font-family:Consolas,monospace;">'
            + (initExpanded ? '\\u00bb' : '\\u00ab') + '</span>';
          var body = document.createElement('div');
          var pad = (bodyPad == null ? '8px' : bodyPad);
          body.style.cssText = 'display:'+(initExpanded?'block':'none')+';padding:'+pad+';'
            + 'background:linear-gradient(180deg,#ffffff,#eef6fd);';
          body.innerHTML = bodyHtml;
          wrap.appendChild(head);
          wrap.appendChild(body);
          head.addEventListener('click', function(){
            var open = (body.style.display === 'none');
            body.style.display = open ? 'block' : 'none';
            var tog = head.querySelector('[data-qq-toggle]');
            if (tog) tog.textContent = open ? '\\u00bb' : '\\u00ab';
            // 只用一个开关记忆总状态（两节同步）
            try { localStorage.setItem('qwQQShowExpanded', open ? '1' : '0'); } catch(e){}
            // 联动另一节
            card.querySelectorAll('[data-qq-toggle]').forEach(function(t){
              t.textContent = open ? '\\u00bb' : '\\u00ab';
            });
            card.querySelectorAll('[data-qq-body]').forEach(function(b){
              b.style.display = open ? 'block' : 'none';
            });
          });
          body.setAttribute('data-qq-body','1');
          return wrap;
        }

        // —— 立绘 —— 撑满面板宽度，点击打开 QQ 秀编辑器
        // 直接读取 localStorage 存档，避免先显示默认图再替换导致闪烁
        var savedOutfit = getStoredOutfit();
        var savedLayers = qqBuildLayers(savedOutfit);

        var innerContent;
        if (savedLayers.length > 0) {
          // 有存档：直接渲染层叠 GIF
          innerContent = '<div style="width:100%;aspect-ratio:132/170;position:relative;">';
          for (var _i=0; _i<savedLayers.length; _i++) {
            innerContent += '<img src="'+savedLayers[_i].image+'" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;z-index:'+savedLayers[_i].z+';" draggable="false" />';
          }
          innerContent += '</div>';
        } else {
          // 无存档：默认静态图
          innerContent = '<div style="width:100%;aspect-ratio:132/170;background:'
            + 'url(\\''+QQSHOW+'\\') center/contain no-repeat;"></div>';
        }

        var mascotHtml =
          '<div style="width:100%;position:relative;cursor:pointer;" class="qq-show-clickable" title="点击编辑 QQ 秀">'
          + innerContent
          + '<div class="qq-show-hover-overlay" style="position:absolute;inset:0;display:flex;align-items:flex-end;justify-content:center;'
          +   'padding-bottom:8px;opacity:0;transition:opacity .2s;'
          +   'background:linear-gradient(transparent 50%,rgba(0,80,160,.6) 100%);pointer-events:none;">'
          +   '<span style="color:#fff;font-size:12px;font-weight:700;text-shadow:0 1px 2px rgba(0,0,0,.4);'
          +     'padding:3px 10px;background:rgba(15,100,180,.75);border-radius:3px;">编辑 QQ 秀 ✨</span>'
          + '</div>'
          + '<div style="margin-top:4px;text-align:center;font-size:11px;color:#124f89;font-weight:700;" class="qq-mascot-name">'+escapeHtml(getProfile().nick)+'</div>'
          + '</div>';

        // 注入 hover 样式（只注入一次）
        if (!document.getElementById('qq-show-hover-css')) {
          var hoverStyle = document.createElement('style');
          hoverStyle.id = 'qq-show-hover-css';
          hoverStyle.textContent = '.qq-show-clickable:hover .qq-show-hover-overlay{opacity:1!important;}'
            + '.qq-show-clickable:active{transform:scale(.98);}';
          document.head.appendChild(hoverStyle);
        }

        var spaceHtml = buildSpaceHtml(getProfile());

        card.appendChild(panelShell('我的形象', mascotHtml, expanded, '0'));
        card.appendChild(panelShell('个人空间', spaceHtml,  expanded));

        dockBody.appendChild(card);

        // 绑定点击事件：点击 QQ 秀立绘打开换装编辑器浮层
        var clickTarget = card.querySelector('.qq-show-clickable');
        if (clickTarget) {
          clickTarget.addEventListener('click', function(e) {
            e.preventDefault();
            e.stopPropagation();
            openQQShowEditor(card);
          });
        }

        // 资料编辑：点击"个人空间"任意字段 → 打开编辑浮层
        var bodies = card.querySelectorAll('[data-qq-body]');
        var spaceBody = bodies[bodies.length - 1];
        function refreshProfileUI() {
          if (spaceBody) spaceBody.innerHTML = buildSpaceHtml(getProfile());
          var nameEl = card.querySelector('.qq-mascot-name');
          if (nameEl) nameEl.textContent = getProfile().nick;
          // 同步左上角侧边栏头像卡的状态文案（另一个注入 IIFE 暴露的钩子）
          if (window.__qwSideCardApply) { try { window.__qwSideCardApply(); } catch(e){} }
        }
        // 暴露真正的“重渲染”钩子：buildQQShow 在卡片已存在时会提前返回、不刷新，
        // 所以侧边栏改状态时必须调它而不是 __qwBuildProfile 才能刷新右侧资料卡。
        window.__qwRefreshProfile = refreshProfileUI;
        // 暴露“打开资料编辑浮层”钩子：供左上角侧边栏昵称/状态点击复用同一个编辑页，
        // 保存后走 refreshProfileUI 同步右侧资料卡 + 左上角昵称/状态。
        window.__qwOpenProfileEditor = function(field) { openProfileEditor(field, refreshProfileUI); };
        if (spaceBody) {
          spaceBody.addEventListener('click', function(e) {
            var cell = e.target.closest ? e.target.closest('.qq-pf-cell') : null;
            if (!cell) return;
            e.preventDefault();
            e.stopPropagation();
            openProfileEditor(cell.getAttribute('data-pf'), refreshProfileUI);
          });
        }

        return 1;
      }
      var pc = buildQQShow();

      if (window.__qwQQResize) window.removeEventListener('resize', window.__qwQQResize);
      window.__qwQQResize = function(){ buildQQShow(); };
      window.addEventListener('resize', window.__qwQQResize);
      window.__qwBuildProfile = buildQQShow;

      return 'titlebar=1, qqshow=' + pc + ', win=' + window.innerWidth;
    })();
  `;
  const r2 = await cdpEval(wsUrl, chromeCode);
  log(`[${host.name}] 顶栏/资料卡: ${JSON.stringify(r2?.result?.value || r2)}`);

  // 第三步 a：注入头像素材库到 window.__qqAvatarGallery
  if (avatarGallery.length > 0) {
    const galleryCode = `window.__qqAvatarGallery = ${JSON.stringify(avatarGallery)}; 'gallery=' + window.__qqAvatarGallery.length;`;
    const rGal = await cdpEval(wsUrl, galleryCode);
    log(`[${host.name}] 头像库注入: ${JSON.stringify(rGal?.result?.value || rGal)}`);
  }

  // 第三步 a2：注入 QQ 秀素材分类到 window.__qqShowCategories
  if (qqshowCategories.length > 0) {
    const catCode = `window.__qqShowCategories = ${JSON.stringify(qqshowCategories)}; 'qqshow_cats=' + window.__qqShowCategories.length;`;
    const rCat = await cdpEval(wsUrl, catCode);
    log(`[${host.name}] QQ 秀素材注入: ${JSON.stringify(rCat?.result?.value || rCat)}`);
  }

  // 第三步 b：侧边栏顶部插入 企鹅 + "我在线上 ▾" + 点击头像换头像（插入 DOM 撑开布局 + observer 兜底）
  const sideCode = `
    (function() {
      var AVATAR = ${JSON.stringify(avatarUri)};
      var CARD_ID = '${SIDE_CARD_ID}';
      var PICKER_ID = '${SIDE_CARD_ID}-picker';
      var LS_KEY = '__qq_skin_avatar_uri';
      var PROFILE_KEY = '__qq_skin_profile';

      // 侧边栏 IIFE 无法访问 chromeCode 的 QQ_STATUSES，这里独立维护一份
      // 与其 label/color 完全一致的有序列表，二者共享 localStorage 里的 __qq_skin_profile。
      var SIDE_STATUS_LIST = [
        { key:'online',    label:'\\u6211\\u5728\\u7ebf\\u4e0a', color:'#2c9b13', dot:'\\u25cf' },
        { key:'qme',       label:'Q\\u6211\\u5427',              color:'#e8342a', dot:'\\u25cf' },
        { key:'away',      label:'\\u79bb\\u5f00',               color:'#f0a020', dot:'\\u25cf' },
        { key:'busy',      label:'\\u5fd9\\u788c',               color:'#e0642a', dot:'\\u25cf' },
        { key:'dnd',       label:'\\u8bf7\\u52ff\\u6253\\u6270', color:'#d02020', dot:'\\u2298' },
        { key:'invisible', label:'\\u9690\\u8eab',               color:'#9aa6ad', dot:'\\u25cf' },
        { key:'offline',   label:'\\u79bb\\u7ebf',               color:'#9aa6ad', dot:'\\u25cb' }
      ];
      function findSideStatus(key) {
        for (var i=0;i<SIDE_STATUS_LIST.length;i++) if (SIDE_STATUS_LIST[i].key===key) return SIDE_STATUS_LIST[i];
        return SIDE_STATUS_LIST[0];
      }
      function getSideStatus() {
        try {
          var p = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}');
          return findSideStatus(p.status);
        } catch(e) { return SIDE_STATUS_LIST[0]; }
      }
      // 昵称（全局唯一）：默认与右侧资料卡一致（'小Q'），二者共享 __qq_skin_profile.nick
      function getSideNick() {
        try {
          var p = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}');
          return (p.nick != null && p.nick !== '') ? String(p.nick) : '\\u5c0fQ';
        } catch(e) { return '\\u5c0fQ'; }
      }
      // 供 chromeCode 的资料编辑器保存后调用，实时同步左上角昵称 + 状态文案
      window.__qwSideCardApply = function() {
        var card = document.getElementById(CARD_ID);
        if (!card) return;
        var span = card.querySelector('.qq-side-status');
        if (span) {
          var st = getSideStatus();
          span.textContent = st.label;
          span.style.setProperty('color', st.color, 'important');
        }
        var nk = card.querySelector('.qq-side-nick');
        if (nk) nk.textContent = getSideNick();
      };
      // 从侧边栏切换状态：写入共享 profile，并同步刷新左上角 + 右侧资料卡
      function setSideStatus(key) {
        var p = {};
        try { p = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}'); } catch(e) { p = {}; }
        p.status = key;
        try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch(e) {}
        if (window.__qwSideCardApply) { try { window.__qwSideCardApply(); } catch(e){} }
        // 刷新右侧资料卡：用真正的重渲染钩子（__qwBuildProfile 在卡片已存在时不刷新）
        if (window.__qwRefreshProfile) { try { window.__qwRefreshProfile(); } catch(e){} }
        else if (window.__qwBuildProfile) { try { window.__qwBuildProfile(); } catch(e){} }
      }

      // -------- 状态选择下拉菜单（点击左上角状态文案弹出） --------
      var STATUS_MENU_ID = CARD_ID + '-status-menu';
      function toggleStatusMenu(anchor) {
        var existing = document.getElementById(STATUS_MENU_ID);
        if (existing) { existing.remove(); return; }
        var rect = anchor.getBoundingClientRect();
        var cur = getSideStatus();
        var menu = document.createElement('div');
        menu.id = STATUS_MENU_ID;
        menu.setAttribute('data-qq-inject','1');
        menu.style.cssText = 'position:fixed;left:' + Math.round(rect.left) + 'px;top:' + Math.round(rect.bottom + 4) + 'px;'
          + 'min-width:132px;z-index:100000;padding:3px;'
          + 'background:linear-gradient(180deg,#f7fbff,#ffffff);'
          + 'border:1px solid #5eaadd;border-radius:5px;'
          + 'box-shadow:0 6px 20px rgba(22,89,139,.22);'
          + 'font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;font-size:12px;';
        SIDE_STATUS_LIST.forEach(function(st) {
          var item = document.createElement('div');
          var sel = (st.key === cur.key);
          item.style.cssText = 'display:flex;align-items:center;gap:7px;padding:5px 9px;border-radius:3px;cursor:pointer;'
            + 'color:#333;' + (sel ? 'background:#dbeeff;font-weight:700;' : '');
          item.innerHTML = '<span style="color:' + st.color + ';font-size:11px;line-height:1;">' + st.dot + '</span>'
            + '<span style="color:' + st.color + ';">' + st.label + '</span>';
          item.addEventListener('mouseenter', function(){ if (!sel) item.style.background = '#eef6ff'; });
          item.addEventListener('mouseleave', function(){ if (!sel) item.style.background = ''; });
          item.addEventListener('click', function(e) {
            e.stopPropagation();
            setSideStatus(st.key);
            menu.remove();
          });
          menu.appendChild(item);
        });
        document.body.appendChild(menu);
        // 点击菜单以外区域关闭
        setTimeout(function(){
          function onDoc(e){
            if (!menu.contains(e.target) && e.target !== anchor) {
              menu.remove();
              document.removeEventListener('mousedown', onDoc, true);
            }
          }
          document.addEventListener('mousedown', onDoc, true);
        }, 0);
      }

      // 从 localStorage 恢复上次选中的头像
      function getActiveAvatar() {
        try { return localStorage.getItem(LS_KEY) || AVATAR; } catch(e) { return AVATAR; }
      }
      function saveAvatar(uri) {
        try { localStorage.setItem(LS_KEY, uri); } catch(e) {}
      }

      function buildCard() {
        var card = document.createElement('div');
        card.id = CARD_ID;
        card.setAttribute('data-qq-inject','1');
        card.style.cssText = 'position:relative;margin:14px 8px 4px;padding:6px 8px;display:flex;align-items:center;gap:8px;'
          + 'border:1px solid #b8d0e5;border-radius:4px;'
          + 'background:linear-gradient(180deg,#ffffff,#eef4fb);'
          + 'box-shadow:inset 0 1px #fff,0 1px 2px rgba(22,89,139,.10);'
          + 'font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;';

        var av = document.createElement('div');
        av.className = 'qq-avatar-box';
        var curAvatar = getActiveAvatar();
        av.style.cssText = 'width:40px;height:40px;flex:0 0 40px;border:1px solid #b8d5ea;border-radius:3px;cursor:pointer;'
          + 'background:#fff url(\\''+curAvatar+'\\') center/30px 30px no-repeat;'
          + 'transition:border-color .2s;';
        av.title = '点击更换头像';
        av.addEventListener('mouseenter', function(){ av.style.borderColor='#087fd1'; });
        av.addEventListener('mouseleave', function(){ av.style.borderColor='#b8d5ea'; });
        av.addEventListener('click', function(e) {
          e.stopPropagation();
          togglePicker(av);
        });
        card.appendChild(av);

        var col = document.createElement('div');
        col.style.cssText = 'flex:1;min-width:0;';
        var sideSt = getSideStatus();

        // 昵称（全局唯一）：读取共享 profile 的 nick，点击打开右侧同一个资料编辑浮层
        var nameDiv = document.createElement('div');
        nameDiv.className = 'qq-side-nick';
        nameDiv.title = '\\u70b9\\u51fb\\u7f16\\u8f91\\u8d44\\u6599';
        nameDiv.style.cssText = 'font-size:13px;font-weight:700;color:#124f89 !important;'
          + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;';
        nameDiv.textContent = getSideNick();
        nameDiv.addEventListener('mouseenter', function(){ nameDiv.style.textShadow = '0 0 1px rgba(8,127,209,.4)'; });
        nameDiv.addEventListener('mouseleave', function(){ nameDiv.style.textShadow = ''; });
        nameDiv.addEventListener('click', function(e) {
          e.stopPropagation();
          e.preventDefault();
          if (window.__qwOpenProfileEditor) { try { window.__qwOpenProfileEditor('nick'); } catch(err){} }
        });
        col.appendChild(nameDiv);

        // 状态：点击弹出 QQ 风格状态下拉切换框
        var trigger = document.createElement('div');
        trigger.className = 'qq-side-status-trigger';
        trigger.title = '\\u70b9\\u51fb\\u5207\\u6362\\u72b6\\u6001';
        trigger.style.cssText = 'margin-top:2px;font-size:12px;cursor:pointer;display:inline-flex;align-items:center;gap:2px;';
        trigger.innerHTML =
          '<span class="qq-side-status" style="color:'+sideSt.color+' !important;">'+sideSt.label+'</span>'
          + '<span style="color:#5c7892 !important;">\\u25be</span>';
        trigger.addEventListener('mouseenter', function(){ trigger.style.textShadow = '0 0 1px rgba(8,127,209,.4)'; });
        trigger.addEventListener('mouseleave', function(){ trigger.style.textShadow = ''; });
        trigger.addEventListener('click', function(e) {
          e.stopPropagation();
          e.preventDefault();
          toggleStatusMenu(trigger);
        });
        col.appendChild(trigger);

        card.appendChild(col);
        return card;
      }

      // -------- 头像选择器面板 --------
      function togglePicker(avBox) {
        var existing = document.getElementById(PICKER_ID);
        if (existing) { existing.remove(); return; }
        var gallery = window.__qqAvatarGallery;
        if (!gallery || gallery.length === 0) return;

        var panel = document.createElement('div');
        panel.id = PICKER_ID;
        panel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);'
          + 'width:420px;max-height:480px;z-index:99999;'
          + 'background:linear-gradient(180deg,#eef6ff,#ffffff);'
          + 'border:2px solid #5eaadd;border-radius:8px;'
          + 'box-shadow:0 8px 32px rgba(22,89,139,.25);'
          + 'display:flex;flex-direction:column;overflow:hidden;'
          + 'font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;';

        // 标题栏
        var header = document.createElement('div');
        header.style.cssText = 'padding:10px 14px;background:linear-gradient(180deg,#3f9ede,#2b7dbe);'
          + 'color:#fff;font-size:13px;font-weight:700;display:flex;align-items:center;justify-content:space-between;';
        header.innerHTML = '<span>选择头像</span>';
        var closeBtn = document.createElement('span');
        closeBtn.textContent = '\\u2715';
        closeBtn.style.cssText = 'cursor:pointer;font-size:16px;opacity:.8;';
        closeBtn.onclick = function(){ panel.remove(); };
        header.appendChild(closeBtn);
        panel.appendChild(header);

        // 分类 tab
        var cats = []; var catMap = {};
        for (var i=0;i<gallery.length;i++) {
          var c = gallery[i].category;
          if (!catMap[c]) { catMap[c]=true; cats.push(c); }
        }
        var tabBar = document.createElement('div');
        tabBar.style.cssText = 'display:flex;gap:0;border-bottom:1px solid #b8d0e5;background:#f4f9ff;flex-shrink:0;';
        var gridWrap = document.createElement('div');
        gridWrap.style.cssText = 'flex:1;overflow-y:auto;padding:10px;';

        function showCategory(cat) {
          gridWrap.innerHTML = '';
          var grid = document.createElement('div');
          grid.style.cssText = 'display:grid;grid-template-columns:repeat(6,1fr);gap:8px;';
          for (var j=0;j<gallery.length;j++) {
            if (gallery[j].category !== cat) continue;
            (function(item){
              var cell = document.createElement('div');
              cell.style.cssText = 'width:56px;height:56px;border:2px solid #d0e4f3;border-radius:4px;cursor:pointer;'
                + 'background:#fff url(\\''+item.uri+'\\') center/cover no-repeat;'
                + 'transition:border-color .15s,transform .15s;';
              cell.addEventListener('mouseenter', function(){ cell.style.borderColor='#087fd1'; cell.style.transform='scale(1.08)'; });
              cell.addEventListener('mouseleave', function(){ cell.style.borderColor='#d0e4f3'; cell.style.transform='scale(1)'; });
              cell.addEventListener('click', function(){
                // 更换头像
                avBox.style.background = '#fff url(\\''+item.uri+'\\') center/30px 30px no-repeat';
                saveAvatar(item.uri);
                // 同步更新右侧 QQ 秀面板里的头像（如有）
                var profileAv = document.querySelector('#${PROFILE_ID} .qq-profile-avatar');
                if (profileAv) profileAv.style.backgroundImage = 'url(\\''+item.uri+'\\')';
                panel.remove();
              });
              grid.appendChild(cell);
            })(gallery[j]);
          }
          gridWrap.appendChild(grid);
          // 更新 tab 选中态
          var tabs = tabBar.children;
          for (var t=0;t<tabs.length;t++) {
            tabs[t].style.background = (tabs[t].dataset.cat===cat) ? '#fff' : 'transparent';
            tabs[t].style.borderBottom = (tabs[t].dataset.cat===cat) ? '2px solid #087fd1' : '2px solid transparent';
          }
        }

        for (var ci=0;ci<cats.length;ci++) {
          (function(cat){
            var tab = document.createElement('div');
            tab.dataset.cat = cat;
            tab.textContent = cat;
            tab.style.cssText = 'padding:6px 14px;font-size:12px;cursor:pointer;border-bottom:2px solid transparent;'
              + 'color:#2b7dbe;white-space:nowrap;user-select:none;';
            tab.addEventListener('click', function(){ showCategory(cat); });
            tabBar.appendChild(tab);
          })(cats[ci]);
        }
        panel.appendChild(tabBar);
        panel.appendChild(gridWrap);
        document.body.appendChild(panel);
        showCategory(cats[0]);

        // 点击面板外关闭
        setTimeout(function(){
          function outsideClick(ev){ if (!panel.contains(ev.target) && ev.target !== avBox) { panel.remove(); document.removeEventListener('mousedown',outsideClick); } }
          document.addEventListener('mousedown', outsideClick);
        }, 100);
      }

      function buildSearch() {
        var box = document.createElement('div');
        box.id = CARD_ID + '-search';
        box.setAttribute('data-qq-inject','1');
        box.style.cssText = 'position:relative;margin:0 8px 6px;height:22px;padding:0 8px 0 24px;'
          + 'display:flex;align-items:center;'
          + 'border:1px solid #b8d0e5;border-radius:3px;'
          + 'background:#fff url("data:image/svg+xml;utf8,'
          + '<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2212%22 height=%2212%22 viewBox=%220 0 12 12%22>'
          + '<circle cx=%225%22 cy=%225%22 r=%223.2%22 fill=%22none%22 stroke=%22%23087fd1%22 stroke-width=%221.4%22/>'
          + '<line x1=%227.5%22 y1=%227.5%22 x2=%2210.5%22 y2=%2210.5%22 stroke=%22%23087fd1%22 stroke-width=%221.6%22 stroke-linecap=%22round%22/>'
          + '</svg>") 7px center no-repeat;'
          + 'box-shadow:inset 0 1px 2px rgba(22,89,139,.06);'
          + 'color:#88a3b8;font-size:12px;'
          + 'font-family:\\'Microsoft YaHei UI\\',\\'微软雅黑\\',\\'PingFang SC\\',sans-serif;';
        box.textContent = '搜索 (Ctrl+F)';
        return box;
      }

      // 各家客户端的侧边栏锚点不一样：优先用显式 data-* 标记，
      // 退而求其次找左侧的窄栏（宽度不到视口一半、高度够高），找不到就不插头像卡
      var SIDE_SELECTORS = [
        '[data-layout-sidebar-content]',
        '[data-sidebar-content]',
        'aside[class*="sidebar"]',
        'nav[class*="sidebar"]',
        'aside',
        'nav'
      ];
      function findSide() {
        for (var i = 0; i < SIDE_SELECTORS.length; i++) {
          var els = document.querySelectorAll(SIDE_SELECTORS[i]);
          for (var j = 0; j < els.length; j++) {
            var el = els[j];
            if (el.querySelector('#' + CARD_ID)) return el;
            var w = el.offsetWidth, h = el.offsetHeight;
            if (w > 80 && w < window.innerWidth * 0.5 && h > window.innerHeight * 0.4) return el;
          }
        }
        return null;
      }

      function ensure() {
        // 左侧导航栏的内容区（会话列表那一条），头像卡插在它的最顶部
        var side = findSide();
        if (!side) return 0;
        if (side.querySelector('#'+CARD_ID)) return 0;
        var card = buildCard();
        var search = buildSearch();
        side.insertBefore(card, side.firstChild);
        side.insertBefore(search, card.nextSibling);
        return 1;
      }

      var scheduled = false;
      function schedule(){
        if (scheduled) return; scheduled = true;
        requestAnimationFrame(function(){ requestAnimationFrame(function(){
          scheduled=false; ensure();
          if (window.__qwBuildProfile) { try { window.__qwBuildProfile(); } catch(e){} }
        }); });
      }

      // 一次性清理：每次注入时移除上一版遗留的头像卡/搜索框，
      // 让 ensure() 用最新的 buildCard() 重建（否则旧卡缺少 .qq-side-status 等新结构）。
      var __oldCard = document.getElementById(CARD_ID);
      if (__oldCard) __oldCard.remove();
      var __oldSearch = document.getElementById(CARD_ID + '-search');
      if (__oldSearch) __oldSearch.remove();

      var n = ensure();
      if (window.__qwQQObs) window.__qwQQObs.disconnect();
      window.__qwQQObs = new MutationObserver(function(){ schedule(); });
      window.__qwQQObs.observe(document.body, { childList:true, subtree:true });

      return 'sidebar card=' + n + ', observer=active, gallery=' + (window.__qqAvatarGallery?window.__qqAvatarGallery.length:0);
    })();
  `;
  const r3 = await cdpEval(wsUrl, sideCode);
  log(`[${host.name}] 侧边栏头像: ${JSON.stringify(r3?.result?.value || r3)}`);

  // 第四步：新任务欢迎页公仔 → 冲浪小黄人
  // 定位欢迎语标题（Qoder 是 h1[data-new-chat-greeting]，其它客户端退而求其次找 greeting 类名），
  // 在问候语之前插入 qq-surfing.png（已带透明通道），用 rAF + Math.sin 做正弦波上下浮动（冲浪）。
  const surfCode = `
    (function() {
      var SURF_URI  = ${JSON.stringify(surfingUri)};
      var STAGE_ATTR = '${MASCOT_STAGE_ATTR}';
      var STYLE_ID   = '${MASCOT_STYLE_ID}';
      var GREETING_SELECTOR = 'h1[data-new-chat-greeting], [data-new-chat-greeting], h1[class*="greeting"]';
      if (!SURF_URI) return 'skip: no qq-surfing image';

      var oldStyle = document.getElementById(STYLE_ID);
      if (oldStyle) oldStyle.remove();
      var st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent =
        '[' + STAGE_ATTR + '] img { image-rendering: -webkit-optimize-contrast; }';
      document.head.appendChild(st);

      // 每个舞台自带一个 rAF 循环，元素被 React 换掉时自动停
      function animateSurfer(img) {
        var t0 = performance.now();
        function tick(now) {
          if (!img.isConnected) return; // 元素被拆掉就不再申请下一帧
          var dt = (now - t0) / 1000; // 秒
          // 正弦波：周期 2s、振幅 7px；额外一个相位差 0.6 的 sin 做轻微翻滚，
          // 让"冲浪"看起来更活，不是纯上下
          var omega = 2 * Math.PI / 2.0;           // 2s 周期
          var y = Math.sin(dt * omega) * 7;        // 振幅 7px
          var rot = Math.sin(dt * omega + 0.6) * 4; // 轻微 ±4°
          img.style.transform = 'translateY(' + y.toFixed(2) + 'px) rotate(' + rot.toFixed(2) + 'deg)';
          window.__qwSurfRAF = requestAnimationFrame(tick);
        }
        window.__qwSurfRAF = requestAnimationFrame(tick);
      }

      function buildStage(host, before) {
        var stage = document.createElement('div');
        stage.setAttribute(STAGE_ATTR, '1');
        stage.style.cssText = 'position:relative;width:96px;height:96px;margin:0 auto;'
          + 'display:flex;align-items:center;justify-content:center;'
          + 'pointer-events:none;overflow:visible;';

        var img = document.createElement('img');
        img.src = SURF_URI;
        img.draggable = false;
        img.style.cssText = 'width:100%;height:100%;object-fit:contain;'
          + 'transform:translateY(0) rotate(0);'
          + 'will-change:transform;'
          + 'user-select:none;';

        stage.appendChild(img);
        host.insertBefore(stage, before);
        animateSurfer(img);
      }

      function ensure() {
        var n = 0;
        var greetings = document.querySelectorAll(GREETING_SELECTOR);
        greetings.forEach(function(h1) {
          var host = h1.parentElement;
          if (!host) return;
          // 只有带 data-new-chat-greeting 标记的欢迎页才藏掉它上方的官方涂鸦插画；
          // 其它客户端不确定上一个兄弟是什么，不动它，只在问候语前插公仔。
          // 舞台插在 h1 之前之后，h1 的前一个兄弟就变成舞台自己了，
          // 所以必须排除掉，否则第二轮 ensure 会把公仔当成涂鸦藏起来。
          if (h1.hasAttribute('data-new-chat-greeting')) {
            var doodle = h1.previousElementSibling;
            if (doodle && !doodle.hasAttribute(STAGE_ATTR) && !doodle.hasAttribute('${DOODLE_HIDDEN_ATTR}')) {
              doodle.setAttribute('${DOODLE_HIDDEN_ATTR}', '1');
              doodle.style.display = 'none';
            }
          }
          if (host.querySelector('[' + STAGE_ATTR + ']')) return;
          buildStage(host, h1);
          n++;
        });
        return n;
      }

      var scheduled = false;
      function schedule() {
        if (scheduled) return; scheduled = true;
        requestAnimationFrame(function(){ requestAnimationFrame(function(){
          scheduled = false; ensure();
        }); });
      }

      var count = ensure();
      if (window.__qwSurfObs) window.__qwSurfObs.disconnect();
      window.__qwSurfObs = new MutationObserver(function(){ schedule(); });
      window.__qwSurfObs.observe(document.body, { childList: true, subtree: true });

      return 'surf mascot: hosts=' + document.querySelectorAll(GREETING_SELECTOR).length + ', built=' + count + ', observer=active';
    })();
  `;
  const r4 = await cdpEval(wsUrl, surfCode);
  log(`[${host.name}] 冲浪公仔: ${JSON.stringify(r4?.result?.value || r4)}`);
}

async function main() {
  log('正在注入 QQ 2007 皮肤...');
  const ctx = await prepare();
  const hosts = await resolveHosts();
  let ok = 0;
  let lastErr = null;
  for (const host of hosts) {
    try {
      await injectInto(ctx, host);
      ok++;
    } catch (e) {
      lastErr = e;
      log(`[${host.name}] 注入失败: ${e.message}`);
    }
  }
  if (!ok) throw lastErr || new Error('没有可注入的宿主');
  log(`QQ 2007 皮肤已生效（${ok}/${hosts.length} 个宿主）`);
}

if (process.argv.includes('--hosts')) {
  scanHosts().then((hosts) => {
    const live = hosts.filter((h) => h.alive);
    if (!live.length) { console.log('没有带调试端口的宿主。'); return; }
    for (const h of live) console.log(`${h.name}\t端口 ${h.port}\t${h.appBin || ''}`);
  }).catch((e) => { console.error('错误：' + e.message); process.exit(1); });
} else {
  const run = REMOVE ? remove() : HEAL ? heal() : main();
  run.catch((err) => {
    if (HEAL) process.exit(0); // 定时自愈：宿主正在启动/关闭时的瞬时失败不记错
    log(`错误: ${err.message}`);
    process.exit(1);
  });
}
