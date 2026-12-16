#!/usr/bin/env node
'use strict';

/*
 * Electron 宿主发现：找出本机所有能通过 CDP 注入的桌面客户端。
 *
 * 不绑定任何具体产品 —— Qoder / 千问办公 / Workbuddy / 豆包 / DeepSeek / Codex
 * 这类客户端都是 Electron，判据只有两条：
 *   1. userData 目录里有 DevToolsActivePort（进程带 --remote-debugging-port 启动）
 *   2. 或者 userData 目录里的 SingletonLock 指向一个还活着的主进程（在跑，但没带端口）
 *
 * 用法：
 *   node hosts.js --list     人类可读列表
 *   node hosts.js --json     JSON 数组，供脚本消费
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SUPPORT_ROOT = path.join(process.env.HOME || '', 'Library/Application Support');

// 内置浏览器、devtools、扩展页、新标签页、data: 等都不是应用主界面，注入时必须排除
const NON_APP_URL = /^(data:|about:|devtools:|chrome-extension:|chrome-untrusted:|chrome:|edge:|view-source:|blob:)/i;

function readPort(userData) {
  try {
    const port = parseInt(fs.readFileSync(path.join(userData, 'DevToolsActivePort'), 'utf8').trim().split('\n')[0], 10);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
  } catch (_) { return 0; }
}

function portAlive(port, timeout = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(v); };
    sock.setTimeout(timeout);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// SingletonLock 是 "<主机名>-<pid>" 形式的符号链接，指向当前持有单例锁的主进程
function lockOwnerPid(userData) {
  let target;
  try { target = fs.readlinkSync(path.join(userData, 'SingletonLock')); } catch (_) { return 0; }
  const m = /-(\d+)$/.exec(String(target));
  return m ? Number(m[1]) : 0;
}

function appBinForPid(pid) {
  let cmd = '';
  try { cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 }).trim(); }
  catch (_) { return ''; }
  const m = /^(.*?\.app\/Contents\/MacOS\/[^ ]+)/.exec(cmd);
  return m ? m[1] : '';
}

function hostKey(userData) {
  let real = userData;
  try { real = fs.realpathSync(userData); } catch (_) {}
  return crypto.createHash('sha256').update(real).digest('hex').slice(0, 12);
}

/**
 * 扫描所有候选宿主。
 * 返回 [{ name, userData, key, port, alive, running, pid, appBin, appPath }]
 *   alive   端口可连（可以直接注入）
 *   running 主进程在跑（即使没带端口，arm 代理可以等它退出后带端口重启）
 */
async function scanHosts() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(SUPPORT_ROOT); } catch (_) { return out; }

  for (const name of names) {
    if (name.startsWith('.')) continue;
    const userData = path.join(SUPPORT_ROOT, name);
    let st;
    try { st = fs.lstatSync(userData); } catch (_) { continue; }
    if (!st.isDirectory()) continue;

    const port = readPort(userData);
    const pid = lockOwnerPid(userData);
    const running = pid > 0 && pidAlive(pid);
    if (!port && !running) continue;

    const alive = port > 0 ? await portAlive(port) : false;
    if (!alive && !running) continue;   // 上次退出留下的残留端口文件

    const appBin = running ? appBinForPid(pid) : '';
    out.push({
      name,
      userData,
      key: hostKey(userData),
      port: alive ? port : 0,
      alive,
      running,
      pid: running ? pid : 0,
      appBin,
      appPath: appBin ? appBin.replace(/\/Contents\/MacOS\/[^/]+$/, '') : ''
    });
  }
  return out;
}

function httpGetJson(url, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => { req.destroy(new Error('timeout')); });
  });
}

/**
 * 从 /json 的 target 列表里挑出应用主界面。
 * 有的客户端主界面是本地页面（file://…/index.html?workbenchScope=primary），
 * 有的把界面放在 WebContentsView 里（type=other，URL 是自家 https 页面），
 * 所以本地页优先，远程页兜底；新标签页、扩展页一律排除。
 */
function pickMainPage(targets) {
  const pages = (targets || []).filter((t) => t && t.webSocketDebuggerUrl && t.url
    && (t.type === 'page' || t.type === 'other') && !NON_APP_URL.test(t.url));
  if (!pages.length) return null;
  return pages.find((t) => /workbenchScope=primary/.test(t.url))
    || pages.find((t) => /^file:/i.test(t.url) && /index\.html/.test(t.url))
    || pages.find((t) => /^file:/i.test(t.url))
    || pages.find((t) => t.type === 'page')
    || pages[0];
}

// --host a --host b / QQSKIN_HOSTS=a,b / hosts.json 里的名字
function parseHostArgs(argv, env, hostsFile) {
  const wanted = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--host' && argv[i + 1]) { wanted.push(argv[++i]); continue; }
    const m = /^--host=(.+)$/.exec(argv[i]);
    if (m) wanted.push(m[1]);
  }
  if (!wanted.length && env) {
    for (const part of String(env).split(',')) {
      const p = part.trim();
      if (p) wanted.push(p);
    }
  }
  if (!wanted.length && hostsFile) {
    try {
      const cfg = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
      for (const h of cfg.hosts || []) if (h && h.name) wanted.push(h.name);
    } catch (_) {}
  }
  return wanted;
}

function selectHosts(all, wanted) {
  if (!wanted.length || wanted.includes('all')) return all;
  return all.filter((h) => wanted.includes(h.name) || wanted.includes(h.userData) || wanted.includes(h.key));
}

module.exports = {
  SUPPORT_ROOT,
  scanHosts,
  selectHosts,
  parseHostArgs,
  pickMainPage,
  httpGetJson,
  readPort,
  portAlive,
  lockOwnerPid,
  appBinForPid,
  hostKey
};

if (require.main === module) {
  const asJson = process.argv.includes('--json');
  scanHosts().then((hosts) => {
    if (asJson) { console.log(JSON.stringify(hosts)); return; }
    if (!hosts.length) { console.log('没有发现带调试端口或正在运行的 Electron 宿主。'); return; }
    for (const h of hosts) {
      const state = h.alive ? `端口 ${h.port}（可注入）` : '在跑但没带调试端口';
      console.log(`${h.name}\n  ${state}\n  userData: ${h.userData}\n  应用: ${h.appBin || '(未识别)'}`);
    }
  }).catch((e) => { console.error('错误：' + e.message); process.exit(1); });
}
