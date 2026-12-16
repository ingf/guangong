#!/usr/bin/env node
// 关帝庙 · 服务器（v1）：匿名身份、心愿墙、孔明灯/长明灯、付费意向统计、敏感词过滤
// 零依赖：Node 22 自带 http 与 node:sqlite。启动：node --experimental-sqlite server/server.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 8742;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.resolve(__dirname, '..');                       // 同时托管静态页面
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_KEY = process.env.ADMIN_KEY || '';                    // 不设则统计接口关闭
const ORIGINS = (process.env.CORS_ORIGINS || 'https://ingf.github.io').split(',').map(s => s.trim()).filter(Boolean);
const DAY = 864e5;

// 档位与价格以服务器为准，客户端传来的价格只用于意向统计
const WTIER = { wood: { p: 0, d: 7 }, red: { p: 6, d: 30 }, gold: { p: 30, d: 365 } };
const LSTY = { paper: 0, lotus: 3, gold: 6, dragon: 6 };
const LMODE = { fly: { p: 0, d: 0 }, l7: { p: 9.9, d: 7 }, l30: { p: 29, d: 30 }, l365: { p: 99, d: 365 } };

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'guandi.db'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, first_ts INTEGER, last_ts INTEGER, ua TEXT);
CREATE TABLE IF NOT EXISTS wishes(id INTEGER PRIMARY KEY, device TEXT, text TEXT, name TEXT, tier TEXT, ts INTEGER, expires INTEGER, fulfilled INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS wishes_live ON wishes(hidden, expires);
CREATE TABLE IF NOT EXISTS lanterns(id INTEGER PRIMARY KEY, device TEXT, text TEXT, name TEXT, style TEXT, mode TEXT, for_name TEXT, ts INTEGER, expires INTEGER, hidden INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS lanterns_ts ON lanterns(hidden, ts);
CREATE TABLE IF NOT EXISTS pay_events(id INTEGER PRIMARY KEY, device TEXT, item TEXT, price REAL, action TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS pay_item ON pay_events(item, action);
CREATE TABLE IF NOT EXISTS rejected(id INTEGER PRIMARY KEY, device TEXT, text TEXT, word TEXT, ts INTEGER);
`);
// Node 22 的 node:sqlite 还是实验特性，长期持有的预编译语句会被提前 finalize，
// 所以这里只存 SQL，每次调用时现编译（SQLite 编译很快，这个量级没有影响）。
const SQL = {
  seen: 'INSERT INTO devices(id,first_ts,last_ts,ua) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET last_ts=excluded.last_ts',
  wishAdd: 'INSERT INTO wishes(device,text,name,tier,ts,expires) VALUES(?,?,?,?,?,?)',
  wishList: 'SELECT id,device,text,name,tier,ts,expires,fulfilled FROM wishes WHERE hidden=0 AND expires>? ORDER BY (CASE tier WHEN \'gold\' THEN 2 WHEN \'red\' THEN 1 ELSE 0 END) DESC, ts DESC LIMIT ?',
  wishFulfill: 'UPDATE wishes SET fulfilled=1, tier=?, expires=? WHERE id=? AND device=?',
  wishGet: 'SELECT * FROM wishes WHERE id=? AND device=?',
  wishDel: 'UPDATE wishes SET hidden=1 WHERE id=? AND device=?',
  lanAdd: 'INSERT INTO lanterns(device,text,name,style,mode,for_name,ts,expires) VALUES(?,?,?,?,?,?,?,?)',
  lanRecent: 'SELECT id,device,text,style,for_name,ts FROM lanterns WHERE hidden=0 AND mode=\'fly\' ORDER BY ts DESC LIMIT ?',
  lamps: 'SELECT id,device,text,style,for_name,ts,expires FROM lanterns WHERE hidden=0 AND mode<>\'fly\' AND expires>? ORDER BY expires-ts DESC, ts DESC LIMIT ?',
  lanCount: 'SELECT COUNT(*) n FROM lanterns',
  wishCount: 'SELECT COUNT(*) n FROM wishes',
  pay: 'INSERT INTO pay_events(device,item,price,action,ts) VALUES(?,?,?,?,?)',
  payStats: 'SELECT item, MAX(price) price, SUM(action=\'show\') shown, SUM(action=\'pay\') pay, SUM(action=\'trial\') trial, SUM(action=\'cancel\') cancel, COUNT(DISTINCT device) devices FROM pay_events GROUP BY item ORDER BY shown DESC',
  devCount: 'SELECT COUNT(*) n FROM devices',
  reject: 'INSERT INTO rejected(device,text,word,ts) VALUES(?,?,?,?)',
  hideWish: 'UPDATE wishes SET hidden=1 WHERE id=?',
  hideLan: 'UPDATE lanterns SET hidden=1 WHERE id=?',
};
const q = {};
for (const k of Object.keys(SQL)) q[k] = { run: (...a) => db.prepare(SQL[k]).run(...a), get: (...a) => db.prepare(SQL[k]).get(...a), all: (...a) => db.prepare(SQL[k]).all(...a) };

// ---------- 敏感词 ----------
let WORDS = [];
function loadWords() {
  try {
    WORDS = fs.readFileSync(path.join(__dirname, 'badwords.txt'), 'utf8').split('\n').map(s => s.trim().toLowerCase()).filter(s => s && !s.startsWith('#'));
  } catch (e) { WORDS = []; }
}
loadWords();
const norm = s => String(s).toLowerCase().replace(/[\s​-‏﻿·.,，。、!！?？~～*_\-—|/\\'"“”‘’()（）\[\]【】<>《》:：;；]+/g, '');
function badWord(text) {
  const n = norm(text);
  if (/(https?:|www\.|\.com|\.cn)/i.test(text)) return '链接';
  if (/\d{7,}/.test(n)) return '号码';                                 // 手机号、QQ、微信号一类
  if (/(微信|vx|v信|加我|qq|扣扣|二维码)/i.test(n)) return '联系方式';
  for (const w of WORDS) if (n.includes(w)) return w;
  return null;
}
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------- 限流（内存，按设备与 IP）----------
const buckets = new Map();
function limited(key, max, winMs) {
  const now = Date.now(); let b = buckets.get(key);
  if (!b || now - b.t > winMs) { b = { t: now, n: 0 }; buckets.set(key, b); }
  return ++b.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 36e5) buckets.delete(k); }, 6e5).unref();

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.webp': 'image/webp' };
function send(res, code, obj) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b); }
function readBody(req) {
  return new Promise((ok, no) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > 8192) { no(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else ch.push(c); });
    req.on('end', () => { if (!ch.length) return ok({}); try { const o = JSON.parse(Buffer.concat(ch).toString('utf8')); ok(o && typeof o === 'object' ? o : {}); } catch (e) { no(Object.assign(new Error('bad json'), { code: 400 })); } });
    req.on('error', no);
  });
}
function serveStatic(req, res, pathname) {
  let rel; try { rel = decodeURIComponent(pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(ROOT, '.' + rel);
  // 只对外提供页面目录，不暴露 server/、docs/、.git
  const top = path.relative(ROOT, file).split(path.sep)[0];
  if (!file.startsWith(ROOT + path.sep) || !(top === 'repro' || top === 'index.html')) { res.writeHead(404); return res.end('Not found'); }
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) { if (!e && st.isDirectory()) { res.writeHead(301, { Location: pathname + '/' }); return res.end(); } res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}
const pubWish = (w, dev) => ({ id: w.id, t: w.text, n: w.name, k: w.tier, ts: w.ts, exp: w.expires, f: w.fulfilled, mine: w.device === dev ? 1 : 0 });

async function api(req, res, url) {
  const ip = req.socket.remoteAddress || '';
  const dev = /^[a-zA-Z0-9-]{16,64}$/.test(req.headers['x-device'] || '') ? req.headers['x-device'] : null;
  const p = url.pathname, m = req.method, now = Date.now();
  if (limited('ip:' + ip, 240, 6e4)) return send(res, 429, { error: '操作太频繁，请稍后再试' });
  if (p === '/api/health') return send(res, 200, { ok: true, ts: now });
  if (dev) q.seen.run(dev, now, now, clean(req.headers['user-agent'], 200));

  if (p === '/api/state' && m === 'GET') {
    return send(res, 200, {
      wishes: q.wishList.all(now, 40).map(w => pubWish(w, dev)),
      lanterns: q.lanRecent.all(30).map(l => ({ t: l.text, s: l.style, f: l.for_name, mine: l.device === dev ? 1 : 0 })),
      lamps: q.lamps.all(now, 12).map(l => ({ id: l.id, t: l.text, s: l.style, f: l.for_name, ts: l.ts, exp: l.expires, mine: l.device === dev ? 1 : 0 })),
      total: { wishes: q.wishCount.get().n, lanterns: q.lanCount.get().n },
    });
  }
  if (p === '/api/stats' && m === 'GET') {
    if (!ADMIN_KEY || url.searchParams.get('key') !== ADMIN_KEY) return send(res, 403, { error: 'forbidden' });
    return send(res, 200, { devices: q.devCount.get().n, wishes: q.wishCount.get().n, lanterns: q.lanCount.get().n, pay: q.payStats.all() });
  }
  if (p === '/api/admin/hide' && m === 'POST') {
    if (!ADMIN_KEY || url.searchParams.get('key') !== ADMIN_KEY) return send(res, 403, { error: 'forbidden' });
    const b = await readBody(req); const r = (b.kind === 'lantern' ? q.hideLan : q.hideWish).run(+b.id || 0); return send(res, 200, { ok: true, changed: r.changes });
  }
  if (m !== 'POST' && m !== 'DELETE') return send(res, 404, { error: 'not found' });
  if (!dev) return send(res, 400, { error: '缺少设备标识' });
  const b = m === 'POST' ? await readBody(req) : {};

  if (p === '/api/pay') {
    const action = ['show', 'pay', 'trial', 'cancel'].includes(b.action) ? b.action : null;
    if (!action) return send(res, 400, { error: 'bad action' });
    if (limited('pay:' + dev, 120, 6e4)) return send(res, 429, { error: 'slow down' });
    q.pay.run(dev, clean(b.item, 80), Math.max(0, Math.min(9999, +b.price || 0)), action, now);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/check') {                                             // 付费弹窗前先审一遍文字
    const texts = [b.text, b.forName].filter(Boolean).map(s => clean(s, 60));
    for (const t of texts) { const w = badWord(t); if (w) { q.reject.run(dev, t, w, now); return send(res, 200, { ok: false, reason: '内容不太合适，换一句吧' }); } }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/wishes') {
    const text = clean(b.text, 40), tier = WTIER[b.tier] ? b.tier : 'wood';
    if (!text) return send(res, 400, { error: '先写下一句心愿' });
    if (limited('wish:' + dev, 6, 36e5) || limited('wiship:' + ip, 40, 36e5)) return send(res, 429, { error: '许愿太频繁了，过一会儿再来' });
    const w = badWord(text); if (w) { q.reject.run(dev, text, w, now); return send(res, 422, { error: '内容不太合适，换一句吧' }); }
    const exp = now + WTIER[tier].d * DAY, r = q.wishAdd.run(dev, text, clean(b.name, 24), tier, now, exp);
    return send(res, 200, { id: Number(r.lastInsertRowid), ts: now, exp });
  }
  let mm;
  if ((mm = p.match(/^\/api\/wishes\/(\d+)\/fulfill$/))) {
    const w = q.wishGet.get(+mm[1], dev); if (!w) return send(res, 404, { error: 'not found' });
    const gold = !!b.gold; q.wishFulfill.run(gold ? 'gold' : w.tier, gold ? now + WTIER.gold.d * DAY : w.expires, w.id, dev);
    return send(res, 200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/wishes\/(\d+)$/)) && m === 'DELETE') { const r = q.wishDel.run(+mm[1], dev); return send(res, 200, { ok: true, changed: r.changes }); }
  if (p === '/api/lanterns') {
    const text = clean(b.text, 24), style = b.style in LSTY ? b.style : 'paper', mode = LMODE[b.mode] ? b.mode : 'fly', forName = clean(b.forName, 8);
    if (!text) return send(res, 400, { error: '先在灯上写一句话' });
    if (limited('lan:' + dev, 12, 36e5) || limited('lanip:' + ip, 60, 36e5)) return send(res, 429, { error: '放灯太频繁了，过一会儿再来' });
    for (const t of [text, forName]) { const w = t && badWord(t); if (w) { q.reject.run(dev, t, w, now); return send(res, 422, { error: '内容不太合适，换一句吧' }); } }
    const exp = LMODE[mode].d ? now + LMODE[mode].d * DAY : 0, r = q.lanAdd.run(dev, text, clean(b.name, 24), style, mode, forName, now, exp);
    return send(res, 200, { id: Number(r.lastInsertRowid), ts: now, exp });
  }
  return send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); return res.end(); }
  if (url.pathname.startsWith('/api/')) {
    const o = req.headers.origin;
    if (o && ORIGINS.includes(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Device'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS'); res.setHeader('Access-Control-Max-Age', '86400'); }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    return api(req, res, url).catch(e => { const c = Number.isInteger(e.code) ? e.code : 0; if (!c) console.error(e); if (!res.headersSent) send(res, c || 500, { error: c ? e.message : 'server error' }); });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  serveStatic(req, res, url.pathname);
});
server.listen(PORT, HOST, () => console.log(`guandi server on http://${HOST}:${PORT}  data=${DATA}  words=${WORDS.length}  admin=${ADMIN_KEY ? 'on' : 'off'}`));
process.on('SIGHUP', loadWords);
