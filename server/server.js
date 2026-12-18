#!/usr/bin/env node
// 关帝庙 · 服务器（v1）：匿名身份、数字文博授权登录、心愿墙、孔明灯/长明灯、付费意向统计、敏感词过滤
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
// 登录：跳数字文博登录页（from=modou），回跳带 ?sz_t=<token>_<uid>，这里拿它去用户信息接口校验
const USERINFO_API = process.env.USERINFO_API || 'https://api.shuziwenbo.cn/mine/v1/userInfo';
const MOCK_LOGIN = process.env.GUANDI_MOCK_LOGIN === '1';           // 仅测试用：sz_t=mock_<昵称>_<uid> 不经校验
const SESSION_DAYS = 30;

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
CREATE TABLE IF NOT EXISTS users(uid TEXT PRIMARY KEY, nickname TEXT, avatar TEXT, created INTEGER, last_login INTEGER, logins INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY, uid TEXT, device TEXT, exp INTEGER);
CREATE TABLE IF NOT EXISTS visits(day TEXT, device TEXT, PRIMARY KEY(day, device)) WITHOUT ROWID;
`);
// 旧库升级：给心愿、灯、设备加上所属账号
for (const t of ['wishes', 'lanterns', 'devices']) if (!db.prepare(`PRAGMA table_info(${t})`).all().some(c => c.name === 'uid')) db.exec(`ALTER TABLE ${t} ADD COLUMN uid TEXT`);
db.exec('CREATE INDEX IF NOT EXISTS wishes_uid ON wishes(uid); CREATE INDEX IF NOT EXISTS lanterns_uid ON lanterns(uid);');
// Node 22 的 node:sqlite 还是实验特性，长期持有的预编译语句会被提前 finalize，
// 所以这里只存 SQL，每次调用时现编译（SQLite 编译很快，这个量级没有影响）。
const SQL = {
  seen: 'INSERT INTO devices(id,first_ts,last_ts,ua) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET last_ts=excluded.last_ts',
  wishAdd: 'INSERT INTO wishes(device,text,name,tier,ts,expires,uid) VALUES(?,?,?,?,?,?,?)',
  wishList: 'SELECT id,device,uid,text,name,tier,ts,expires,fulfilled FROM wishes WHERE hidden=0 AND expires>? ORDER BY (CASE tier WHEN \'gold\' THEN 2 WHEN \'red\' THEN 1 ELSE 0 END) DESC, ts DESC LIMIT ?',
  wishFulfill: 'UPDATE wishes SET fulfilled=1, tier=?, expires=? WHERE id=?',
  wishGet: 'SELECT * FROM wishes WHERE id=? AND hidden=0 AND (device=? OR uid=?)',
  wishDel: 'UPDATE wishes SET hidden=1 WHERE id=? AND (device=? OR uid=?)',
  lanAdd: 'INSERT INTO lanterns(device,text,name,style,mode,for_name,ts,expires,uid) VALUES(?,?,?,?,?,?,?,?,?)',
  lanRecent: 'SELECT id,device,uid,text,style,for_name,ts FROM lanterns WHERE hidden=0 AND mode=\'fly\' ORDER BY ts DESC LIMIT ?',
  lamps: 'SELECT id,device,uid,text,style,for_name,ts,expires FROM lanterns WHERE hidden=0 AND mode<>\'fly\' AND expires>? ORDER BY expires-ts DESC, ts DESC LIMIT ?',
  lanCount: 'SELECT COUNT(*) n FROM lanterns',
  wishCount: 'SELECT COUNT(*) n FROM wishes',
  pay: 'INSERT INTO pay_events(device,item,price,action,ts) VALUES(?,?,?,?,?)',
  payStats: 'SELECT item, MAX(price) price, SUM(action=\'show\') shown, SUM(action=\'pay\') pay, SUM(action=\'trial\') trial, SUM(action=\'cancel\') cancel, COUNT(DISTINCT device) devices FROM pay_events GROUP BY item ORDER BY shown DESC',
  devCount: 'SELECT COUNT(*) n FROM devices',
  reject: 'INSERT INTO rejected(device,text,word,ts) VALUES(?,?,?,?)',
  // hidden：0 正常，1 用户自己取下，2 后台隐藏（可恢复）
  hideWish: 'UPDATE wishes SET hidden=? WHERE id=? AND hidden<>1',
  hideLan: 'UPDATE lanterns SET hidden=? WHERE id=? AND hidden<>1',
  visit: 'INSERT OR IGNORE INTO visits(day,device) VALUES(?,?)',
  rejCount: 'SELECT COUNT(*) n FROM rejected',
  admWishes: 'SELECT id,device,uid,text,name,tier,ts,expires,fulfilled,hidden FROM wishes WHERE id<? ORDER BY id DESC LIMIT ?',
  admLans: 'SELECT id,device,uid,text,name,style,mode,for_name,ts,expires,hidden FROM lanterns WHERE id<? ORDER BY id DESC LIMIT ?',
  admRej: 'SELECT id,device,text,word,ts FROM rejected WHERE id<? ORDER BY id DESC LIMIT ?',
  admUsers: 'SELECT u.uid,u.nickname,u.avatar,u.created,u.last_login,u.logins,(SELECT COUNT(*) FROM wishes w WHERE w.uid=u.uid) wishes,(SELECT COUNT(*) FROM lanterns l WHERE l.uid=u.uid) lanterns FROM users u ORDER BY u.last_login DESC LIMIT 300',
  dayVisit: 'SELECT day d, COUNT(*) n FROM visits WHERE day>=? GROUP BY day',
  dayUser: `SELECT ${'DAYOF(created)'} d, COUNT(*) n FROM users WHERE created>=? GROUP BY d`,
  dayWish: `SELECT ${'DAYOF(ts)'} d, COUNT(*) n, COUNT(DISTINCT device) devices FROM wishes WHERE ts>=? GROUP BY d`,
  dayLan: `SELECT ${'DAYOF(ts)'} d, COUNT(*) n, COUNT(DISTINCT device) devices FROM lanterns WHERE ts>=? GROUP BY d`,
  dayPay: `SELECT ${'DAYOF(ts)'} d, SUM(action='show') shown, SUM(action='pay') pay, SUM(action='trial') trial, SUM(action='cancel') cancel, COUNT(DISTINCT device) devices FROM pay_events WHERE ts>=? GROUP BY d`,
  userUp: 'INSERT INTO users(uid,nickname,avatar,created,last_login,logins) VALUES(?,?,?,?,?,1) ON CONFLICT(uid) DO UPDATE SET nickname=excluded.nickname, avatar=excluded.avatar, last_login=excluded.last_login, logins=logins+1',
  userGet: 'SELECT uid,nickname,avatar FROM users WHERE uid=?',
  userCount: 'SELECT COUNT(*) n FROM users',
  sessAdd: 'INSERT INTO sessions(sid,uid,device,exp) VALUES(?,?,?,?)',
  sessGet: 'SELECT uid,exp FROM sessions WHERE sid=?',
  sessDel: 'DELETE FROM sessions WHERE sid=?',
  sessGc: 'DELETE FROM sessions WHERE exp<?',
  // 登录时把这台设备上还没归属的心愿和灯归到账号名下
  bindWishes: 'UPDATE wishes SET uid=? WHERE device=? AND uid IS NULL',
  bindLans: 'UPDATE lanterns SET uid=? WHERE device=? AND uid IS NULL',
  bindDev: 'UPDATE devices SET uid=? WHERE id=?',
  myWishes: 'SELECT id,device,uid,text,name,tier,ts,expires,fulfilled FROM wishes WHERE hidden=0 AND uid=? AND expires>? ORDER BY ts DESC LIMIT 30',
  myLamps: 'SELECT id,text,style,for_name,ts,expires FROM lanterns WHERE hidden=0 AND uid=? AND mode<>\'fly\' AND expires>? ORDER BY ts DESC LIMIT 12',
};
for (const k of Object.keys(SQL)) SQL[k] = SQL[k].replace(/DAYOF\((\w+)\)/g, "date(($1+28800000)/1000,'unixepoch')");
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
function send(res, code, obj, extra) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }); res.end(b); }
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
// ---------- 登录会话 ----------
const cnDay = ts => new Date(ts + 288e5).toISOString().slice(0, 10);   // 北京时间的日期
const httpErr = (code, msg) => Object.assign(new Error(msg), { code });
function cookies(req) {
  const o = {};
  for (const s of String(req.headers.cookie || '').split(';')) { const i = s.indexOf('='); if (i > 0) o[s.slice(0, i).trim()] = s.slice(i + 1).trim(); }
  return o;
}
function currentUser(req) {
  const sid = cookies(req).gd_sid; if (!sid || !/^[a-f0-9]{48}$/.test(sid)) return null;
  const s = q.sessGet.get(sid); if (!s) return null;
  if (s.exp < Date.now()) { q.sessDel.run(sid); return null; }
  return q.userGet.get(s.uid) || null;
}
// sz_t 形如 <token>_<uid>；用数字文博的用户信息接口确认它是真的，再取昵称头像。不保存 token 和手机号
async function verifySzT(szt) {
  szt = String(szt || ''); const i = szt.lastIndexOf('_');
  if (i <= 0 || szt.length > 600) throw httpErr(400, '登录参数无效');
  const token = szt.slice(0, i), uid = szt.slice(i + 1);
  if (!/^[\w-]{1,64}$/.test(uid)) throw httpErr(400, '登录参数无效');
  if (MOCK_LOGIN && token.startsWith('mock_')) return { uid, nickname: token.slice(5) || '测试用户', avatar: '' };
  let body;
  try {
    const r = await fetch(`${USERINFO_API}?${new URLSearchParams({ platform: 'msite', token, uid })}`, { signal: AbortSignal.timeout(8000) });
    body = await r.json();
  } catch (e) { throw httpErr(502, '登录服务暂时不可用，请稍后再试'); }
  if (!body || body.code !== 200 || !body.data) throw httpErr(401, '登录已失效，请重新登录');
  const d = body.data, av = String(d.avatar ?? d.headImg ?? d.headimgurl ?? '');
  return { uid: String(d.uid ?? uid), nickname: clean(d.nickName ?? d.nickname ?? d.name ?? '', 20) || '文博用户', avatar: /^https:\/\//.test(av) ? av.slice(0, 300) : '' };
}
const sidCookie = (req, sid, age) => ({ 'Set-Cookie': `gd_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}` });
const pubUser = u => u && { uid: u.uid, nickname: u.nickname, avatar: u.avatar };
const own = (r, dev, uid) => ((dev && r.device === dev) || (uid && r.uid === uid) ? 1 : 0);
const pubWish = (w, dev, uid) => ({ id: w.id, t: w.text, n: w.name, k: w.tier, ts: w.ts, exp: w.expires, f: w.fulfilled, mine: own(w, dev, uid) });

async function api(req, res, url) {
  // 经 Cloudflare Tunnel 进来的请求，连接地址是本机，真实访客地址在 CF-Connecting-IP 里；只在连接来自本机时才信这个头
  const peer = req.socket.remoteAddress || '';
  const local = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  const ip = (local && String(req.headers['cf-connecting-ip'] || '').trim()) || peer;
  const dev = /^[a-zA-Z0-9-]{16,64}$/.test(req.headers['x-device'] || '') ? req.headers['x-device'] : null;
  const p = url.pathname, m = req.method, now = Date.now();
  if (limited('ip:' + ip, 240, 6e4)) return send(res, 429, { error: '操作太频繁，请稍后再试' });
  if (p === '/api/health') return send(res, 200, { ok: true, ts: now });
  if (dev) { q.seen.run(dev, now, now, clean(req.headers['user-agent'], 200)); q.visit.run(cnDay(now), dev); }
  const user = currentUser(req), uid = user ? user.uid : null;

  if (p === '/api/me' && m === 'GET') return send(res, 200, { user: pubUser(user) });
  if (p === '/api/login' && m === 'POST') {
    if (limited('login:' + ip, 20, 6e5)) return send(res, 429, { error: '登录太频繁了，过一会儿再试' });
    const info = await verifySzT((await readBody(req)).sz_t);
    q.userUp.run(info.uid, info.nickname, info.avatar, now, now);
    const sid = require('node:crypto').randomBytes(24).toString('hex');
    q.sessGc.run(now); q.sessAdd.run(sid, info.uid, dev, now + SESSION_DAYS * DAY);
    if (dev) { q.bindWishes.run(info.uid, dev); q.bindLans.run(info.uid, dev); q.bindDev.run(info.uid, dev); }
    return send(res, 200, { user: pubUser(info) }, sidCookie(req, sid, SESSION_DAYS * 86400));
  }
  if (p === '/api/logout' && m === 'POST') {
    const sid = cookies(req).gd_sid; if (sid) q.sessDel.run(sid);
    return send(res, 200, { ok: true }, sidCookie(req, '', 0));
  }

  if (p === '/api/state' && m === 'GET') {
    return send(res, 200, {
      wishes: q.wishList.all(now, 40).map(w => pubWish(w, dev, uid)),
      lanterns: q.lanRecent.all(30).map(l => ({ t: l.text, s: l.style, f: l.for_name, mine: own(l, dev, uid) })),
      lamps: q.lamps.all(now, 12).map(l => ({ id: l.id, t: l.text, s: l.style, f: l.for_name, ts: l.ts, exp: l.expires, mine: own(l, dev, uid) })),
      // 登录后带上账号名下全部还在展示期的心愿和长明灯，换设备时页面据此补齐
      my: uid ? { wishes: q.myWishes.all(uid, now).map(w => pubWish(w, dev, uid)), lamps: q.myLamps.all(uid, now).map(l => ({ id: l.id, t: l.text, s: l.style, f: l.for_name, ts: l.ts, exp: l.expires })) } : null,
      total: { wishes: q.wishCount.get().n, lanterns: q.lanCount.get().n },
    });
  }
  if (p === '/api/stats' || p.startsWith('/api/admin/')) {
    // 后台：密钥放在 X-Admin-Key 头里（也兼容 ?key=）。密钥错了按 IP 限次，防止被试出来
    const key = String(req.headers['x-admin-key'] || url.searchParams.get('key') || '');
    const a = Buffer.from(key), k = Buffer.from(ADMIN_KEY);
    if (!ADMIN_KEY || a.length !== k.length || !require('node:crypto').timingSafeEqual(a, k)) {
      if (limited('admfail:' + ip, 10, 6e5)) return send(res, 429, { error: '尝试次数太多，请十分钟后再试' });
      return send(res, 403, { error: 'forbidden' });
    }
    const totals = () => ({ devices: q.devCount.get().n, users: q.userCount.get().n, wishes: q.wishCount.get().n, lanterns: q.lanCount.get().n, rejected: q.rejCount.get().n });
    if (p === '/api/stats' && m === 'GET') return send(res, 200, { ...totals(), pay: q.payStats.all() });
    if (p === '/api/admin/overview' && m === 'GET') {
      const days = 30, from = now - (days - 1) * DAY, d0 = cnDay(from), since = Date.parse(d0 + 'T00:00:00+08:00');
      const by = rows => Object.fromEntries(rows.map(r => [r.d, r]));
      const V = by(q.dayVisit.all(d0)), U = by(q.dayUser.all(since)), W = by(q.dayWish.all(since)), L = by(q.dayLan.all(since)), P = by(q.dayPay.all(since));
      const daily = [];
      for (let i = days - 1; i >= 0; i--) { const d = cnDay(now - i * DAY), p = P[d] || {}; daily.push({ d, visits: V[d]?.n || 0, users: U[d]?.n || 0, wishes: W[d]?.n || 0, lanterns: L[d]?.n || 0, shown: p.shown || 0, pay: p.pay || 0, trial: p.trial || 0, cancel: p.cancel || 0, payDevices: p.devices || 0 }); }
      return send(res, 200, { totals: totals(), pay: q.payStats.all(), daily: daily.reverse() });
    }
    const before = +url.searchParams.get('before') || Number.MAX_SAFE_INTEGER, lim = 50;
    if (p === '/api/admin/wishes' && m === 'GET') return send(res, 200, { rows: q.admWishes.all(before, lim), lim });
    if (p === '/api/admin/lanterns' && m === 'GET') return send(res, 200, { rows: q.admLans.all(before, lim), lim });
    if (p === '/api/admin/rejected' && m === 'GET') return send(res, 200, { rows: q.admRej.all(before, lim), lim });
    if (p === '/api/admin/users' && m === 'GET') return send(res, 200, { rows: q.admUsers.all() });
    if (p === '/api/admin/hide' && m === 'POST') {
      const b = await readBody(req), r = (b.kind === 'lantern' ? q.hideLan : q.hideWish).run(b.hidden === 0 ? 0 : 2, +b.id || 0);
      return send(res, 200, { ok: true, changed: Number(r.changes) });
    }
    return send(res, 404, { error: 'not found' });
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
    const exp = now + WTIER[tier].d * DAY, r = q.wishAdd.run(dev, text, clean(b.name, 24), tier, now, exp, uid);
    return send(res, 200, { id: Number(r.lastInsertRowid), ts: now, exp });
  }
  let mm;
  if ((mm = p.match(/^\/api\/wishes\/(\d+)\/fulfill$/))) {
    const w = q.wishGet.get(+mm[1], dev, uid); if (!w) return send(res, 404, { error: 'not found' });
    const gold = !!b.gold; q.wishFulfill.run(gold ? 'gold' : w.tier, gold ? now + WTIER.gold.d * DAY : w.expires, w.id);
    return send(res, 200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/wishes\/(\d+)$/)) && m === 'DELETE') { const r = q.wishDel.run(+mm[1], dev, uid); return send(res, 200, { ok: true, changed: r.changes }); }
  if (p === '/api/lanterns') {
    const text = clean(b.text, 24), style = b.style in LSTY ? b.style : 'paper', mode = LMODE[b.mode] ? b.mode : 'fly', forName = clean(b.forName, 8);
    if (!text) return send(res, 400, { error: '先在灯上写一句话' });
    if (limited('lan:' + dev, 12, 36e5) || limited('lanip:' + ip, 60, 36e5)) return send(res, 429, { error: '放灯太频繁了，过一会儿再来' });
    for (const t of [text, forName]) { const w = t && badWord(t); if (w) { q.reject.run(dev, t, w, now); return send(res, 422, { error: '内容不太合适，换一句吧' }); } }
    const exp = LMODE[mode].d ? now + LMODE[mode].d * DAY : 0, r = q.lanAdd.run(dev, text, clean(b.name, 24), style, mode, forName, now, exp, uid);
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
  if (url.pathname === '/admin' || url.pathname === '/admin/') {       // 后台页面本身不含数据，数据接口要密钥
    return fs.readFile(path.join(__dirname, 'admin.html'), (e, buf) => {
      if (e) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'none'" });
      res.end(buf);
    });
  }
  serveStatic(req, res, url.pathname);
});
server.listen(PORT, HOST, () => console.log(`guandi server on http://${HOST}:${PORT}  data=${DATA}  words=${WORDS.length}  admin=${ADMIN_KEY ? 'on' : 'off'}`));
process.on('SIGHUP', loadWords);
