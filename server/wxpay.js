// 微信支付 APIv3 客户端（零依赖）：下单（JSAPI / H5 / Native）、查单、关单、回调验签与解密、公众号网页授权取 openid
// 配置放在 server/data/wxpay.json（不进 git），字段见 server/README.md
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const HOST = process.env.WXPAY_HOST || 'https://api.mch.weixin.qq.com';   // 只在本地测试时改

function load(dir) {
  const file = path.join(dir, 'wxpay.json');
  if (!fs.existsSync(file)) return null;
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rd = p => fs.readFileSync(path.isAbsolute(p) ? p : path.join(dir, p), 'utf8');
  for (const k of ['mchid', 'appid', 'serial', 'keyFile', 'apiV3Key', 'pubKeyFile', 'pubKeyId', 'publicUrl'])
    if (!c[k]) throw new Error(`wxpay.json 缺少 ${k}`);
  if (Buffer.byteLength(c.apiV3Key) !== 32) throw new Error('wxpay.json 的 apiV3Key 应为 32 位');
  const pubPem = rd(c.pubKeyFile);
  return {
    mchid: String(c.mchid), appid: c.appid, serial: c.serial, apiV3Key: c.apiV3Key,
    appSecret: c.appSecret || '',                       // 公众号 AppSecret：微信内 JSAPI 支付取 openid 用
    h5: !!c.h5,                                          // 商户平台开通了 H5 支付才设 true
    test: !!c.test,                                      // 实测用：所有项目一律收 0.01 元
    publicUrl: c.publicUrl.replace(/\/$/, ''),
    key: crypto.createPrivateKey(rd(c.keyFile)),
    // 微信支付公钥（新商户默认）或平台证书都行；Wechatpay-Serial 头要和 pubKeyId 对上
    pub: /BEGIN CERTIFICATE/.test(pubPem) ? new crypto.X509Certificate(pubPem).publicKey : crypto.createPublicKey(pubPem),
    pubKeyId: c.pubKeyId,
  };
}

const nonce = () => crypto.randomBytes(16).toString('hex');
const sign = (C, msg) => crypto.sign('sha256', Buffer.from(msg), C.key).toString('base64');

async function call(C, method, urlPath, body) {
  const ts = Math.floor(Date.now() / 1000).toString(), n = nonce(), b = body ? JSON.stringify(body) : '';
  const sig = sign(C, `${method}\n${urlPath}\n${ts}\n${n}\n${b}\n`);
  const r = await fetch(HOST + urlPath, {
    method, body: b || undefined, signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: `WECHATPAY2-SHA256-RSA2048 mchid="${C.mchid}",nonce_str="${n}",signature="${sig}",timestamp="${ts}",serial_no="${C.serial}"`,
      Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'guandi-server',
    },
  });
  const text = await r.text(); let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (e) { /* 非 JSON */ }
  if (!r.ok) throw Object.assign(new Error(`wxpay ${r.status} ${data.code || ''} ${data.message || text.slice(0, 200)}`), { wx: data, status: r.status });
  return data;
}

// 下单。kind: jsapi | h5 | native。返回前端要用的东西
async function prepay(C, kind, o) {
  const body = {
    appid: C.appid, mchid: C.mchid, description: o.description, out_trade_no: o.no,
    time_expire: o.expire, notify_url: C.publicUrl + '/api/wxpay/notify', amount: { total: o.amount, currency: 'CNY' },
  };
  if (kind === 'jsapi') {
    body.payer = { openid: o.openid };
    const d = await call(C, 'POST', '/v3/pay/transactions/jsapi', body);
    const p = { appId: C.appid, timeStamp: Math.floor(Date.now() / 1000).toString(), nonceStr: nonce(), package: 'prepay_id=' + d.prepay_id, signType: 'RSA' };
    p.paySign = sign(C, `${p.appId}\n${p.timeStamp}\n${p.nonceStr}\n${p.package}\n`);
    return { jsapi: p };
  }
  if (kind === 'h5') {
    body.scene_info = { payer_client_ip: o.ip, h5_info: { type: 'Wap' } };
    return { h5_url: (await call(C, 'POST', '/v3/pay/transactions/h5', body)).h5_url };
  }
  return { code_url: (await call(C, 'POST', '/v3/pay/transactions/native', body)).code_url };
}

const query = (C, no) => call(C, 'GET', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(no)}?mchid=${C.mchid}`);
const close = (C, no) => call(C, 'POST', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(no)}/close`, { mchid: C.mchid });

// 回调：先验签（防伪造），再解密出交易结果
function notify(C, headers, raw) {
  const ts = String(headers['wechatpay-timestamp'] || ''), n = String(headers['wechatpay-nonce'] || ''), sig = String(headers['wechatpay-signature'] || '');
  const serial = String(headers['wechatpay-serial'] || '');
  if (serial !== C.pubKeyId) throw new Error('回调公钥编号不符：' + serial);
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - +ts) > 300) throw new Error('回调时间戳过期');
  if (!crypto.verify('sha256', Buffer.from(`${ts}\n${n}\n${raw}\n`), C.pub, Buffer.from(sig, 'base64'))) throw new Error('回调签名不对');
  const body = JSON.parse(raw), r = body.resource || {};
  if (r.algorithm !== 'AEAD_AES_256_GCM') throw new Error('回调加密算法不认识');
  const buf = Buffer.from(r.ciphertext, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(C.apiV3Key), Buffer.from(r.nonce));
  d.setAuthTag(buf.subarray(buf.length - 16)); d.setAAD(Buffer.from(r.associated_data || ''));
  const plain = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8');
  return { event: body.event_type, tx: JSON.parse(plain) };
}

// 公众号网页授权（静默，snsapi_base）：跳过去，带 code 回来，换 openid
const oauthUrl = (C, back) => 'https://open.weixin.qq.com/connect/oauth2/authorize?' + new URLSearchParams({
  appid: C.appid, redirect_uri: `${C.publicUrl}/api/wx/oauth/cb?back=${encodeURIComponent(back)}`, response_type: 'code', scope: 'snsapi_base', state: 'gd',
}) + '#wechat_redirect';
async function openidOf(C, code) {
  const r = await fetch('https://api.weixin.qq.com/sns/oauth2/access_token?' + new URLSearchParams({ appid: C.appid, secret: C.appSecret, code, grant_type: 'authorization_code' }), { signal: AbortSignal.timeout(8000) });
  const d = await r.json();
  if (!d.openid) throw new Error('取 openid 失败：' + (d.errmsg || d.errcode));
  return d.openid;
}

module.exports = { load, prepay, query, close, notify, oauthUrl, openidOf };
