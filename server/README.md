# 关帝庙服务器（v1）

一个 Node 进程 + 一个 SQLite 文件，零依赖。同时托管页面（`/repro/…`）和接口（`/api/…`）。

## 启动

```bash
HOST=127.0.0.1 PORT=8742 ADMIN_KEY=自己定一个长密钥 server/run.sh
```

需要 Node 22+。数据在 `server/data/guandi.db`（不进 git）。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `8742` | 监听地址 |
| `ADMIN_KEY` | 空（统计接口关闭） | 查看统计、隐藏内容用的密钥 |
| `CORS_ORIGINS` | `https://ingf.github.io` | 允许跨域调用接口的前端地址，逗号分隔 |
| `DATA_DIR` | `server/data` | 数据库目录 |

## 做了什么

- **匿名身份**：页面第一次打开时生成一个设备 ID，存在本机，每次请求带在 `X-Device` 头里。没有登录。
- **心愿墙**：`POST /api/wishes` 挂牌，`POST /api/wishes/:id/fulfill` 还愿，`DELETE /api/wishes/:id` 取下。到期时间由服务器按档位算。
- **孔明灯 / 长明灯**：`POST /api/lanterns`。
- **页面取数**：`GET /api/state` 返回还在展示期的心愿、最近放飞的灯、还亮着的长明灯。
- **付费意向**：`POST /api/pay` 记录弹出 / 点支付 / 体验 / 取消。
- **敏感词**：`badwords.txt` 词库，外加拦截链接、长数字、联系方式。被拦的内容记在 `rejected` 表里。改词库后 `kill -HUP <pid>` 重新加载。
- **限流**：每台设备每小时 6 条心愿、12 盏灯；每个 IP 每分钟 240 次请求。

## 看数据

```bash
curl "http://127.0.0.1:8742/api/stats?key=$ADMIN_KEY"
# 隐藏一条不合适的内容
curl -X POST -H 'Content-Type: application/json' -d '{"kind":"wish","id":12}' "http://127.0.0.1:8742/api/admin/hide?key=$ADMIN_KEY"
```

## 前端怎么连

页面默认调同源的 `/api`。连不上就自动退回纯本机模式（心愿墙和满天灯用示例数据）。
前端和接口不同源时（比如页面在 GitHub Pages），用 `?api=https://你的域名` 或在页面里设 `window.GUANDI_API`。
GitHub Pages 是 HTTPS，接口也必须是 HTTPS，否则浏览器会拦。

## 还没做

- 登录、真支付（需要公众号、商户号、备案域名）。
- 付费档位目前不校验是否真的付了钱：假付费阶段任何人都能挂金牌。接支付时要在服务器校验订单。
- 敏感词库只是起步用的小词库，正式上线前要换成完整词库或接审核接口。
- 匿名 ID 可以伪造，限流主要靠 IP。
