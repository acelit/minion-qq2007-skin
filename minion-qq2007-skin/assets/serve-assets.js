#!/usr/bin/env node
'use strict';
// QQ 秀素材本地静态服务：页面 CSP 的 img-src 不含 file:，素材只能走 http://127.0.0.1
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, 'qqshow-assets');
const PORT = parseInt(process.env.QQSKIN_ASSET_PORT || '47821', 10);
const PID_FILE = path.join(__dirname, 'serve-assets.pid');
const MIME = {
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

const server = http.createServer((req, res) => {
  let rel;
  try { rel = decodeURIComponent((req.url || '').split('?')[0]); } catch (e) { res.writeHead(400); res.end(); return; }
  const file = path.normalize(path.join(ROOT, rel.replace(/^\/+/, '')));
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'max-age=86400'
    });
    res.end(buf);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch (e) {}
});

const shutdown = () => {
  try { fs.unlinkSync(PID_FILE); } catch (e) {}
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
