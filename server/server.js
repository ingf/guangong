#!/usr/bin/env node
// 关帝庙 · 服务器（v1）：匿名身份、数字文博授权登录、心愿墙、孔明灯/长明灯、微信支付、付费意向统计、敏感词过滤
// 零依赖：Node 22 自带 http 与 node:sqlite。启动：node --experimental-sqlite server/server.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const wxpay = require('./wxpay');
const qr = require('./qr');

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
const FOR_P = 9.9, EXTRA_P = 1;                                     // 为他人点灯加价；今日免费一盏放过后再放一盏
const WNAME = { red: '红绸心愿牌', gold: '鎏金心愿牌' }, SNAME = { paper: '纸灯', lotus: '莲花灯', gold: '关帝金灯', dragon: '青龙灯' }, MNAME = { fly: '放飞', l7: '长明7天', l30: '长明30天', l365: '长明1年' };

// 支付：server/data/wxpay.json 存在就走真微信支付；否则 GUANDI_MOCK_PAY=1 时走模拟支付（测试用）；都没有就是原来的假付费（只记意向）
let WX = null;
try { WX = wxpay.load(DATA); } catch (e) { console.error('微信支付配置有误，支付未开启：', e.message); }
const PAYMODE = WX ? 'wxpay' : process.env.GUANDI_MOCK_PAY === '1' ? 'mock' : 'off';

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
-- 订单：amount 单位是分；payload 是付款成功后要发放的东西；result 是发放结果
CREATE TABLE IF NOT EXISTS orders(no TEXT PRIMARY KEY, device TEXT, uid TEXT, kind TEXT, item TEXT, payload TEXT, amount INTEGER, channel TEXT, status TEXT, tx TEXT, created INTEGER, paid_ts INTEGER, result TEXT);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status, created);
`);
// 旧库升级：给心愿、灯、设备加上所属账号
const addCol = (t, c) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT`); };
for (const t of ['wishes', 'lanterns', 'devices']) addCol(t, 'uid');
for (const t of ['wishes', 'lanterns']) addCol(t, 'ord');               // 付费发放的记下订单号；免费的为空
db.exec('CREATE INDEX IF NOT EXISTS wishes_uid ON wishes(uid); CREATE INDEX IF NOT EXISTS lanterns_uid ON lanterns(uid);');
// Node 22 的 node:sqlite 还是实验特性，长期持有的预编译语句会被提前 finalize，
// 所以这里只存 SQL，每次调用时现编译（SQLite 编译很快，这个量级没有影响）。
const SQL = {
  seen: 'INSERT INTO devices(id,first_ts,last_ts,ua) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET last_ts=excluded.last_ts',
  wishAdd: 'INSERT INTO wishes(device,text,name,tier,ts,expires,uid,ord) VALUES(?,?,?,?,?,?,?,?)',
  wishList: 'SELECT id,device,uid,text,name,tier,ts,expires,fulfilled FROM wishes WHERE hidden=0 AND expires>? ORDER BY (CASE tier WHEN \'gold\' THEN 2 WHEN \'red\' THEN 1 ELSE 0 END) DESC, ts DESC LIMIT ?',
  wishFulfill: 'UPDATE wishes SET fulfilled=1, tier=?, expires=? WHERE id=?',
  wishGet: 'SELECT * FROM wishes WHERE id=? AND hidden=0 AND (device=? OR uid=?)',
  wishDel: 'UPDATE wishes SET hidden=1 WHERE id=? AND (device=? OR uid=?)',
  lanAdd: 'INSERT INTO lanterns(device,text,name,style,mode,for_name,ts,expires,uid,ord) VALUES(?,?,?,?,?,?,?,?,?,?)',
  lanFreeToday: 'SELECT COUNT(*) n FROM lanterns WHERE (device=? OR uid=?) AND ord IS NULL AND ts>=?',
  lanRecent: 'SELECT id,device,uid,text,style,for_name,ts FROM lanterns WHERE hidden=0 AND mode=\'fly\' ORDER BY ts DESC LIMIT ?',
  lamps: 'SELECT id,device,uid,text,style,for_name,ts,expires FROM lanterns WHERE hidden=0 AND mode<>\'fly\' AND expires>? ORDER BY expires-ts DESC, ts DESC LIMIT ?',
  lanCount: 'SELECT COUNT(*) n FROM lanterns',
  wishCount: 'SELECT COUNT(*) n FROM wishes',
  pay: 'INSERT INTO pay_events(device,item,price,action,ts) VALUES(?,?,?,?,?)',
  payStats: 'SELECT item, MAX(price) price, SUM(action=\'show\') shown, SUM(action=\'pay\') pay, SUM(action=\'paid\') paid, SUM(action=\'trial\') trial, SUM(action=\'cancel\') cancel, COUNT(DISTINCT device) devices FROM pay_events GROUP BY item ORDER BY shown DESC',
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
  dayPay: `SELECT ${'DAYOF(ts)'} d, SUM(action='show') shown, SUM(action='pay') pay, SUM(action='paid') paid, SUM(action='trial') trial, SUM(action='cancel') cancel, COUNT(DISTINCT device) devices FROM pay_events WHERE ts>=? GROUP BY d`,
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
  ordAdd: 'INSERT INTO orders(no,device,uid,kind,item,payload,amount,channel,status,created) VALUES(?,?,?,?,?,?,?,?,\'pending\',?)',
  ordGet: 'SELECT * FROM orders WHERE no=?',
  ordPaid: 'UPDATE orders SET status=\'paid\', tx=?, paid_ts=? WHERE no=? AND status<>\'paid\'',
  ordResult: 'UPDATE orders SET result=? WHERE no=?',
  ordClose: 'UPDATE orders SET status=\'closed\' WHERE no=? AND status=\'pending\'',
  ordTotals: 'SELECT COUNT(*) n, COALESCE(SUM(amount),0) fen FROM orders WHERE status=\'paid\'',
  dayOrd: `SELECT ${'DAYOF(paid_ts)'} d, COUNT(*) n, SUM(amount) fen FROM orders WHERE status='paid' AND paid_ts>=? GROUP BY d`,
  admOrders: 'SELECT created id,no,device,uid,kind,item,amount,channel,status,tx,created,paid_ts FROM orders WHERE created<? ORDER BY created DESC LIMIT ?',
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

// ---------- 在场：谁此刻在庙里（只放内存，不落库）----------
// 页面每 1.5 秒左右上报一次自己的位置和姿势，同时取回其他人的。超过 8 秒没上报就算离开。
const PRES = new Map(), PIDS = new Map(), EVENTS = [];               // 设备 -> 状态；公开编号 -> 设备；最近的动态（放灯、挂牌）
const PSECRET = crypto.randomBytes(16); let evSeq = 0;
// 设备 ID 相当于匿名用户的凭证，不能发给别人；对外只用它的哈希
const pidOf = dev => crypto.createHash('sha256').update(PSECRET).update(dev).digest('hex').slice(0, 12);
const numIn = (v, a, b, d = 0) => { v = +v; return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
const r2 = v => Math.round(v * 100) / 100;
function presSweep(now) {
  for (const [d, e] of PRES) if (now - e.ts > 8000) { PRES.delete(d); PIDS.delete(e.id); }
  while (EVENTS.length && now - EVENTS[0].ts > 20000) EVENTS.shift();
}
setInterval(() => presSweep(Date.now()), 4000).unref();
// 头像：登录用户的头像在别的域名上，页面要把它画进 3D 场景必须同源，所以由服务器代取并缓存
const AVATARS = new Map();
async function avatarOf(uid) {
  const now = Date.now(), c = AVATARS.get(uid); if (c && now - c.ts < 6 * 36e5) return c;
  const u = q.userGet.get(uid); let out = { ts: now, buf: null, type: '' };
  try {
    const url = new URL(u && u.avatar || '');
    if (url.protocol !== 'https:' || url.port || /^[\d.]+$|^\[|^localhost$|\.local$|\.internal$/i.test(url.hostname)) throw 0;
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(6000) }), type = String(r.headers.get('content-type') || '').split(';')[0];
    if (!r.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type) || +r.headers.get('content-length') > 15e5) throw 0;
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 15e5) throw 0;
    out = { ts: now, buf, type };
  } catch (e) { /* 取不到就当没有头像 */ }
  if (AVATARS.size > 500) AVATARS.delete(AVATARS.keys().next().value);
  AVATARS.set(uid, out); return out;
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.webp': 'image/webp' };
function send(res, code, obj, extra) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }); res.end(b); }
function readRaw(req, max = 8192) {
  return new Promise((ok, no) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > max) { no(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else ch.push(c); });
    req.on('end', () => ok(Buffer.concat(ch).toString('utf8')));
    req.on('error', no);
  });
}
async function readBody(req) {
  const s = await readRaw(req); if (!s) return {};
  try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : {}; } catch (e) { throw Object.assign(new Error('bad json'), { code: 400 }); }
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
// ---------- 支付 ----------
// 价格和要发放的东西都在服务器按档位重新算，客户端只说想买什么。付款成功（回调或查单）后由服务器发放，页面关了也不丢
const fen = y => Math.round(y * 100);
const cnDayStart = ts => Date.parse(cnDay(ts) + 'T00:00:00+08:00');
function priceOf(b, dev, uid) {
  if (b.kind === 'wish') {
    const text = clean(b.text, 40), tier = b.tier;
    if (!text) throw httpErr(400, '先写下一句心愿');
    if (!WTIER[tier] || !WTIER[tier].p) throw httpErr(400, '这一档不用付款');
    return { amount: fen(WTIER[tier].p), desc: '关帝庙-' + WNAME[tier], texts: [text], payload: { text, name: clean(b.name, 24), tier } };
  }
  if (b.kind === 'lantern') {
    const text = clean(b.text, 24), style = b.style in LSTY ? b.style : 'paper', mode = LMODE[b.mode] ? b.mode : 'fly', forName = clean(b.forName, 8);
    if (!text) throw httpErr(400, '先在灯上写一句话');
    let yuan = LSTY[style] + LMODE[mode].p + (forName ? FOR_P : 0);
    if (!yuan) yuan = EXTRA_P;                                         // 免费款也来下单，只能是今天免费那盏放过了
    const parts = [SNAME[style]]; if (mode !== 'fly') parts.push(MNAME[mode]); if (forName) parts.push('为他人点灯');
    return { amount: fen(yuan), desc: '关帝庙-' + parts.join('-'), texts: [text, forName], payload: { text, name: clean(b.name, 24), style, mode, forName } };
  }
  if (b.kind === 'fulfill') {
    const w = q.wishGet.get(+b.wish || 0, dev, uid);
    if (!w) throw httpErr(404, '找不到这块心愿牌');
    if (w.tier === 'gold') throw httpErr(400, '已经是金牌了');
    return { amount: fen(WTIER.gold.p), desc: '关帝庙-还愿金牌', texts: [], payload: { wish: w.id } };
  }
  throw httpErr(400, '不认识的项目');
}
// 发放：挂牌、点灯、换还愿金牌
function grant(o, now) {
  const P = JSON.parse(o.payload);
  if (o.kind === 'wish') {
    const exp = now + WTIER[P.tier].d * DAY, r = q.wishAdd.run(o.device, P.text, P.name, P.tier, now, exp, o.uid, o.no);
    return { kind: 'wish', id: Number(r.lastInsertRowid), ts: now, exp, t: P.text, n: P.name, k: P.tier };
  }
  if (o.kind === 'lantern') {
    const d = LMODE[P.mode].d, exp = d ? now + d * DAY : 0, r = q.lanAdd.run(o.device, P.text, P.name, P.style, P.mode, P.forName, now, exp, o.uid, o.no);
    return { kind: 'lantern', id: Number(r.lastInsertRowid), ts: now, exp, t: P.text, s: P.style, m: P.mode, f: P.forName };
  }
  const exp = now + WTIER.gold.d * DAY; q.wishFulfill.run('gold', exp, P.wish);
  return { kind: 'fulfill', id: P.wish, ts: now, exp };
}
// 标记已付并发放，重复通知只发一次
function markPaid(no, tx, total, now) {
  const o = q.ordGet.get(no); if (!o) throw new Error('订单不存在 ' + no);
  if (o.status === 'paid') return o;
  if (total !== o.amount) throw new Error(`订单金额不符 ${no}：付了 ${total}，应付 ${o.amount}`);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (Number(q.ordPaid.run(tx, now, no).changes)) {
      q.ordResult.run(JSON.stringify(grant(o, now)), no);
      q.pay.run(o.device, o.item, o.amount / 100, 'paid', now);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return q.ordGet.get(no);
}
// 页面轮询时，回调还没到就主动去微信查一次（每单最多 3 秒一次）
const LASTQ = new Map();
async function refreshOrder(o) {
  const now = Date.now();
  if (o.status !== 'pending' || PAYMODE !== 'wxpay' || now - o.created > 2 * 36e5 || now - (LASTQ.get(o.no) || 0) < 3000) return o;
  if (LASTQ.size > 2000) LASTQ.clear(); LASTQ.set(o.no, now);
  let tx; try { tx = await wxpay.query(WX, o.no); } catch (e) { return o; }
  if (tx.trade_state === 'SUCCESS' && tx.mchid === WX.mchid) return markPaid(o.no, tx.transaction_id, tx.amount.total, Date.now());
  if (['CLOSED', 'REVOKED', 'PAYERROR'].includes(tx.trade_state)) { q.ordClose.run(o.no); return q.ordGet.get(o.no); }
  return o;
}
const pubOrder = o => ({ no: o.no, status: o.status, amount: o.amount, kind: o.kind, result: o.result ? JSON.parse(o.result) : null });
const ownOrder = (o, dev, uid) => o && ((dev && o.device === dev) || (uid && o.uid === uid));
const cnTime = ts => new Date(ts + 288e5).toISOString().slice(0, 19) + '+08:00';
const okOid = s => /^[\w-]{10,64}$/.test(s || '');
const safeBack = s => (/^\/(?![/\\])[^\s\\]{0,300}$/.test(s || '') ? s : '/repro/05-sansa/');
const redirect = (res, loc, extra) => { res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store', ...extra }); res.end(); };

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
  if (limited('ip:' + ip, 600, 6e4)) return send(res, 429, { error: '操作太频繁，请稍后再试' });
  if (p === '/api/health') return send(res, 200, { ok: true, ts: now });
  // 微信支付回调：验签、解密，付款成功就发放。处理失败回 FAIL，微信会稍后重发
  if (p === '/api/wxpay/notify' && m === 'POST') {
    if (!WX) return send(res, 404, { error: 'not found' });
    const raw = await readRaw(req, 65536);
    try {
      const { event, tx } = wxpay.notify(WX, req.headers, raw);
      if (event === 'TRANSACTION.SUCCESS' && tx.trade_state === 'SUCCESS') {
        if (tx.mchid !== WX.mchid || tx.appid !== WX.appid) throw new Error('回调商户号或 appid 不符');
        markPaid(tx.out_trade_no, tx.transaction_id, tx.amount.total, Date.now());
      }
    } catch (e) { console.error('支付回调处理失败：', e.message); return send(res, 500, { code: 'FAIL', message: '处理失败' }); }
    res.writeHead(204); return res.end();
  }
  // 微信里付款要 openid：静默授权跳一趟，openid 存在 cookie 里
  if (p === '/api/wx/oauth' && m === 'GET') {
    if (!WX || !WX.appSecret) return send(res, 404, { error: 'not found' });
    return redirect(res, wxpay.oauthUrl(WX, safeBack(url.searchParams.get('back'))));
  }
  if (p === '/api/wx/oauth/cb' && m === 'GET') {
    if (!WX || !WX.appSecret) return send(res, 404, { error: 'not found' });
    const back = safeBack(url.searchParams.get('back'));
    if (limited('oauth:' + ip, 30, 6e5)) return redirect(res, back);
    try {
      const oid = await wxpay.openidOf(WX, String(url.searchParams.get('code') || '').slice(0, 200));
      return redirect(res, back, { 'Set-Cookie': `gd_oid=${oid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}` });
    } catch (e) { console.error(e.message); return redirect(res, back); }
  }
  if (dev) { q.seen.run(dev, now, now, clean(req.headers['user-agent'], 200)); q.visit.run(cnDay(now), dev); }
  const user = currentUser(req), uid = user ? user.uid : null;

  if (p === '/api/me' && m === 'GET') return send(res, 200, { user: pubUser(user) });
  let am;
  if (m === 'GET' && (am = p.match(/^\/api\/avatar\/([a-f0-9]{12})$/))) {
    const e = PRES.get(PIDS.get(am[1])), a = e && e.uid ? await avatarOf(e.uid) : null;
    if (!a || !a.buf) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': a.type, 'Content-Length': a.buf.length, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' }); return res.end(a.buf);
  }
  if (p === '/api/presence' && m === 'POST') {
    if (!dev) return send(res, 400, { error: '缺少设备标识' });
    if (limited('pres:' + dev, 90, 6e4)) return send(res, 429, { error: 'slow down' });
    const b = await readBody(req), id = pidOf(dev), old = PRES.get(dev);
    let name = clean(b.n, 16); if (!name || badWord(name)) name = '香客';
    const pose = Array.isArray(b.p) ? b.p.slice(0, 5).map(v => r2(numIn(v, 0, 1))) : [0, 0, 0, 0, 0]; while (pose.length < 5) pose.push(0);
    PRES.set(dev, { id, x: r2(numIn(b.x, -18, 18)), z: r2(numIn(b.z, -2, 49, 43)), h: r2(numIn(b.h, -7, 7)), p: pose, f: numIn(b.f, 0, 3) | 0, n: name, uid, nick: user ? user.nickname : '', av: user && user.avatar ? 1 : 0, ts: now, since: old ? old.since : now });
    PIDS.set(id, dev);
    // 动态只带类型和样式，不带文字：文字要过审核，走心愿墙和灯的接口
    for (const e of Array.isArray(b.ev) ? b.ev.slice(0, 3) : []) {
      if (!e || limited('pev:' + dev, 12, 6e4)) break;
      if (e.k === 'lan' && e.s in LSTY) EVENTS.push({ seq: ++evSeq, id, ts: now, k: 'lan', s: e.s, lamp: LMODE[e.m] && e.m !== 'fly' ? 1 : 0 });
      else if (e.k === 'wish' && WTIER[e.t]) EVENTS.push({ seq: ++evSeq, id, ts: now, k: 'wish', t: e.t });
    }
    const since = Number.isInteger(b.since) ? b.since : evSeq, list = [];
    for (const [d, e] of PRES) { if (d === dev || now - e.ts > 8000) continue; list.push({ id: e.id, x: e.x, z: e.z, h: e.h, p: e.p, f: e.f, n: e.n, nick: e.nick, av: e.av }); if (list.length >= 40) break; }
    return send(res, 200, { id, n: PRES.size, list, seq: evSeq, ev: EVENTS.filter(e => e.seq > since && e.id !== id).map(({ ts, ...e }) => e) });
  }
  if (p === '/api/login' && m === 'POST') {
    if (limited('login:' + ip, 20, 6e5)) return send(res, 429, { error: '登录太频繁了，过一会儿再试' });
    const info = await verifySzT((await readBody(req)).sz_t);
    q.userUp.run(info.uid, info.nickname, info.avatar, now, now);
    const sid = crypto.randomBytes(24).toString('hex');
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
    if (!ADMIN_KEY || a.length !== k.length || !crypto.timingSafeEqual(a, k)) {
      if (limited('admfail:' + ip, 10, 6e5)) return send(res, 429, { error: '尝试次数太多，请十分钟后再试' });
      return send(res, 403, { error: 'forbidden' });
    }
    const totals = () => { const o = q.ordTotals.get(); return { online: (presSweep(now), PRES.size), devices: q.devCount.get().n, users: q.userCount.get().n, wishes: q.wishCount.get().n, lanterns: q.lanCount.get().n, rejected: q.rejCount.get().n, orders: o.n, revenue: o.fen / 100, payMode: PAYMODE }; };
    if (p === '/api/stats' && m === 'GET') return send(res, 200, { ...totals(), pay: q.payStats.all() });
    if (p === '/api/admin/overview' && m === 'GET') {
      const days = 30, from = now - (days - 1) * DAY, d0 = cnDay(from), since = Date.parse(d0 + 'T00:00:00+08:00');
      const by = rows => Object.fromEntries(rows.map(r => [r.d, r]));
      const V = by(q.dayVisit.all(d0)), U = by(q.dayUser.all(since)), W = by(q.dayWish.all(since)), L = by(q.dayLan.all(since)), P = by(q.dayPay.all(since)), O = by(q.dayOrd.all(since));
      const daily = [];
      for (let i = days - 1; i >= 0; i--) { const d = cnDay(now - i * DAY), p = P[d] || {}; daily.push({ d, visits: V[d]?.n || 0, users: U[d]?.n || 0, wishes: W[d]?.n || 0, lanterns: L[d]?.n || 0, shown: p.shown || 0, pay: p.pay || 0, orders: O[d]?.n || 0, revenue: (O[d]?.fen || 0) / 100, trial: p.trial || 0, cancel: p.cancel || 0, payDevices: p.devices || 0 }); }
      return send(res, 200, { totals: totals(), pay: q.payStats.all(), daily: daily.reverse() });
    }
    const before = +url.searchParams.get('before') || Number.MAX_SAFE_INTEGER, lim = 50;
    if (p === '/api/admin/wishes' && m === 'GET') return send(res, 200, { rows: q.admWishes.all(before, lim), lim });
    if (p === '/api/admin/lanterns' && m === 'GET') return send(res, 200, { rows: q.admLans.all(before, lim), lim });
    if (p === '/api/admin/rejected' && m === 'GET') return send(res, 200, { rows: q.admRej.all(before, lim), lim });
    if (p === '/api/admin/orders' && m === 'GET') return send(res, 200, { rows: q.admOrders.all(+url.searchParams.get('before') || Number.MAX_SAFE_INTEGER, lim), lim });
    if (p === '/api/admin/users' && m === 'GET') return send(res, 200, { rows: q.admUsers.all() });
    if (p === '/api/admin/hide' && m === 'POST') {
      const b = await readBody(req), r = (b.kind === 'lantern' ? q.hideLan : q.hideWish).run(b.hidden === 0 ? 0 : 2, +b.id || 0);
      return send(res, 200, { ok: true, changed: Number(r.changes) });
    }
    return send(res, 404, { error: 'not found' });
  }
  if (p === '/api/pay/config' && m === 'GET') return send(res, 200, { mode: PAYMODE, h5: !!(WX && WX.h5), jsapi: !!(WX && WX.appSecret), openid: okOid(cookies(req).gd_oid) });
  if (p === '/api/order' && m === 'POST') {
    if (PAYMODE === 'off') return send(res, 404, { error: '支付还没开放' });
    if (!dev) return send(res, 400, { error: '缺少设备标识' });
    if (limited('ord:' + dev, 30, 36e5) || limited('ordip:' + ip, 90, 36e5)) return send(res, 429, { error: '下单太频繁了，过一会儿再试' });
    const b = await readBody(req), P = priceOf(b, dev, uid);
    for (const t of P.texts) { const w = t && badWord(t); if (w) { q.reject.run(dev, t, w, now); return send(res, 422, { error: '内容不太合适，换一句吧' }); } }
    let ch = PAYMODE === 'mock' ? 'mock' : ['jsapi', 'h5', 'native'].includes(b.channel) ? b.channel : 'native';
    if (ch === 'h5' && !WX.h5) ch = 'native';
    const openid = cookies(req).gd_oid, back = safeBack(b.back);
    if (ch === 'jsapi' && !WX.appSecret) ch = 'native';
    if (ch === 'jsapi' && !okOid(openid)) return send(res, 409, { error: '需要先在微信里授权', oauth: '/api/wx/oauth?back=' + encodeURIComponent(back) });
    const no = 'GD' + cnDay(now).replace(/-/g, '') + crypto.randomBytes(8).toString('hex');
    if (WX && WX.test) P.amount = 1;
    q.ordAdd.run(no, dev, uid, b.kind, clean(b.item, 80) || P.desc, JSON.stringify(P.payload), P.amount, ch, now);
    const out = { no, amount: P.amount, channel: ch };
    if (ch === 'mock') return send(res, 200, out);
    try {
      const r = await wxpay.prepay(WX, ch, { no, description: P.desc, amount: P.amount, expire: cnTime(now + 15 * 6e4), openid, ip });
      if (r.jsapi) out.jsapi = r.jsapi;
      else if (r.h5_url) out.h5_url = r.h5_url + '&redirect_url=' + encodeURIComponent(WX.publicUrl + back + (back.includes('?') ? '&' : '?') + 'payorder=' + no);
      else out.qr = 'data:image/svg+xml;base64,' + Buffer.from(qr.svg(r.code_url)).toString('base64');
    } catch (e) { console.error('微信支付下单失败', no, e.message); q.ordClose.run(no); return send(res, 502, { error: '微信支付下单失败，请稍后再试' }); }
    return send(res, 200, out);
  }
  let om;
  if ((om = p.match(/^\/api\/order\/(GD\w{8,40})(\/mockpay)?$/))) {
    if (limited('ordq:' + (dev || ip), 120, 6e4)) return send(res, 429, { error: 'slow down' });
    let o = q.ordGet.get(om[1]); if (!ownOrder(o, dev, uid)) return send(res, 404, { error: '找不到订单' });
    if (om[2]) { if (m !== 'POST' || PAYMODE !== 'mock') return send(res, 404, { error: 'not found' }); o = markPaid(o.no, 'MOCK-' + o.no, o.amount, now); }
    else if (m === 'GET') o = await refreshOrder(o);
    else return send(res, 404, { error: 'not found' });
    return send(res, 200, pubOrder(o));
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
    if (PAYMODE !== 'off' && WTIER[tier].p) return send(res, 402, { error: '这一档要先付款' });
    const w = badWord(text); if (w) { q.reject.run(dev, text, w, now); return send(res, 422, { error: '内容不太合适，换一句吧' }); }
    const exp = now + WTIER[tier].d * DAY, r = q.wishAdd.run(dev, text, clean(b.name, 24), tier, now, exp, uid, null);
    return send(res, 200, { id: Number(r.lastInsertRowid), ts: now, exp });
  }
  let mm;
  if ((mm = p.match(/^\/api\/wishes\/(\d+)\/fulfill$/))) {
    const w = q.wishGet.get(+mm[1], dev, uid); if (!w) return send(res, 404, { error: 'not found' });
    const gold = !!b.gold && PAYMODE === 'off'; q.wishFulfill.run(gold ? 'gold' : w.tier, gold ? now + WTIER.gold.d * DAY : w.expires, w.id);
    return send(res, 200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/wishes\/(\d+)$/)) && m === 'DELETE') { const r = q.wishDel.run(+mm[1], dev, uid); return send(res, 200, { ok: true, changed: r.changes }); }
  if (p === '/api/lanterns') {
    const text = clean(b.text, 24), style = b.style in LSTY ? b.style : 'paper', mode = LMODE[b.mode] ? b.mode : 'fly', forName = clean(b.forName, 8);
    if (!text) return send(res, 400, { error: '先在灯上写一句话' });
    if (limited('lan:' + dev, 12, 36e5) || limited('lanip:' + ip, 60, 36e5)) return send(res, 429, { error: '放灯太频繁了，过一会儿再来' });
    if (PAYMODE !== 'off') {                                            // 开了支付：免费的只有每天一盏素纸灯放飞
      if (LSTY[style] || LMODE[mode].p || forName) return send(res, 402, { error: '这盏灯要先付款' });
      if (q.lanFreeToday.get(dev, uid, cnDayStart(now)).n >= 1) return send(res, 402, { error: '今天免费的一盏已经放过了', extra: 1 });
    }
    for (const t of [text, forName]) { const w = t && badWord(t); if (w) { q.reject.run(dev, t, w, now); return send(res, 422, { error: '内容不太合适，换一句吧' }); } }
    const exp = LMODE[mode].d ? now + LMODE[mode].d * DAY : 0, r = q.lanAdd.run(dev, text, clean(b.name, 24), style, mode, forName, now, exp, uid, null);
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
  // 公众号「网页授权域名」校验文件：把下载的 MP_verify_xxx.txt 放进 server/data/
  if (/^\/MP_verify_\w{1,40}\.txt$/.test(url.pathname)) {
    return fs.readFile(path.join(DATA, url.pathname.slice(1)), (e, buf) => { if (e) { res.writeHead(404); return res.end('Not found'); } res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(buf); });
  }
  if (url.pathname === '/admin' || url.pathname === '/admin/') {       // 后台页面本身不含数据，数据接口要密钥
    return fs.readFile(path.join(__dirname, 'admin.html'), (e, buf) => {
      if (e) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'none'" });
      res.end(buf);
    });
  }
  serveStatic(req, res, url.pathname);
});
server.listen(PORT, HOST, () => console.log(`guandi server on http://${HOST}:${PORT}  data=${DATA}  words=${WORDS.length}  admin=${ADMIN_KEY ? 'on' : 'off'}  pay=${PAYMODE}`));
process.on('SIGHUP', loadWords);
