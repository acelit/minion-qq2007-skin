#!/usr/bin/env node
'use strict';

/*
 * 让目标客户端每次启动都带 CDP 调试端口。
 *
 * 调试开关只能在进程启动时给，而皮肤靠 CDP 注入，所以需要有人把客户端
 * 用 --remote-debugging-port=0 拉起来。这个代理不杀进程：它只在客户端
 * 自己退出之后，用同一个可执行文件带端口重新启动一次；客户端没在跑就待命。
 *
 * 环境变量：
 *   SKIN_ARM_APP_BIN    客户端可执行文件绝对路径
 *   SKIN_ARM_USER_DATA  客户端 userData 目录（含 DevToolsActivePort / SingletonLock）
 *   SKIN_ARM_LOG        日志文件
 *   SKIN_ARM_NAME       日志里显示的名字，默认取 userData 目录名
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const APP_BIN = (process.env.SKIN_ARM_APP_BIN || '').trim();
const USER_DATA = (process.env.SKIN_ARM_USER_DATA || '').trim();
const LOG = (process.env.SKIN_ARM_LOG || '').trim();
const NAME = (process.env.SKIN_ARM_NAME || path.basename(USER_DATA)).trim();

if (!APP_BIN || !USER_DATA || !LOG) {
  console.error('arm: SKIN_ARM_APP_BIN / SKIN_ARM_USER_DATA / SKIN_ARM_LOG 必填');
  process.exit(2);
}

const PORT_FILE = path.join(USER_DATA, 'DevToolsActivePort');
const LOCK_FILE = path.join(USER_DATA, 'SingletonLock');
const DISABLE = path.join(path.dirname(LOG), 'arm.disable');
const VERIFY_MS = 60000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function say(msg) {
  const t = new Date().toTimeString().slice(0, 8);
  try { fs.appendFileSync(LOG, t + ' ' + msg + '\n'); } catch (_) {}
}

function sh(cmd, args) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }); }
  catch (e) { return (e && e.stdout) || ''; }
}

function mainPids() {
  const out = sh('/bin/ps', ['-Ao', 'pid=,command=']);
  const pids = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const argv = m[2].trim();
    if (argv !== APP_BIN && !argv.startsWith(APP_BIN + ' ')) continue;
    if (argv.includes('--type=')) continue;
    pids.push(Number(m[1]));
  }
  return pids;
}

function lockOwnerPid() {
  let target;
  try { target = fs.readlinkSync(LOCK_FILE); } catch (_) { return null; }
  const m = String(target).match(/-(\d+)$/);
  return m ? Number(m[1]) : null;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function cdpPort() {
  try {
    const port = parseInt(fs.readFileSync(PORT_FILE, 'utf8').split('\n')[0].trim(), 10);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
  } catch (_) { return 0; }
}

function listenerPid(port) {
  const out = sh('/usr/sbin/lsof', ['-nP', '-tiTCP:' + port, '-sTCP:LISTEN']);
  const pid = parseInt(String(out).trim().split('\n')[0], 10);
  return Number.isInteger(pid) ? pid : 0;
}

// 端口文件可能是上次退出留下的，所以要确认监听者就是当前主进程且持有单例锁
function verify() {
  const port = cdpPort();
  if (!port) return { ok: false, why: '没有端口文件' };
  const lpid = listenerPid(port);
  if (!lpid) return { ok: false, why: '端口 ' + port + ' 无监听者' };
  if (!mainPids().includes(lpid)) return { ok: false, why: '监听者不是 ' + NAME + ' 主进程' };
  if (lockOwnerPid() !== lpid) return { ok: false, why: '单例锁持有者与监听者不一致' };
  return { ok: true, port, pid: lpid };
}

function launch() {
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  const child = spawn(APP_BIN, ['--remote-debugging-port=0'], { detached: true, stdio: 'ignore', env });
  child.unref();
  return child.pid;
}

async function main() {
  if (process.argv.includes('--check')) {
    const v = verify();
    console.log(JSON.stringify(v));
    process.exit(v.ok ? 0 : 1);
  }
  if (fs.existsSync(DISABLE)) { say('已停用（' + DISABLE + ' 存在）'); return; }

  const pre = verify();
  say(pre.ok ? NAME + ' 已带调试端口（' + pre.port + '），待命' : '待命：' + pre.why);

  let busy = false;
  let sawWithoutCdp = false;

  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (fs.existsSync(DISABLE)) { say('已停用'); process.exit(0); }

      const cur = verify();
      if (cur.ok) { sawWithoutCdp = false; return; }

      const owner = lockOwnerPid();
      const running = owner !== null && pidAlive(owner);
      if (running) { sawWithoutCdp = true; return; }   // 用户还开着，等他自己退出
      if (!sawWithoutCdp) return;                      // 从没见它开过，不主动拉起

      // 刚观察到「没带端口在跑」→ 现在它退出了，带端口重新拉起
      sawWithoutCdp = false;
      const pid = launch();
      say(NAME + ' 已退出，带调试端口重新启动（pid ' + pid + '）');

      const deadline = Date.now() + VERIFY_MS;
      let last = '';
      while (Date.now() < deadline) {
        await sleep(1500);
        const v = verify();
        if (v.ok) { say('已验证：端口 ' + v.port + '，pid ' + v.pid); return; }
        if (v.why !== last) { say('  ...' + v.why); last = v.why; }
        if (!pidAlive(pid)) {
          const winner = lockOwnerPid();
          if (winner !== null && pidAlive(winner)) say('被 pid ' + winner + ' 抢先，继续待命');
          else say('启动进程已退出，放弃本次');
          return;
        }
      }
      say('60 秒内没验证到调试端口，继续待命');
    } catch (e) {
      say('出错：' + (e && e.message));
    } finally {
      busy = false;
    }
  }, 3000);
}

main().catch((e) => { say('fatal: ' + (e && e.message)); process.exit(1); });
