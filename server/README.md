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

- **匿名身份**：页面第一次打开时生成一个设备 ID，存在本机，每次请求带在 `X-Device` 头里。不登录也能用。
- **登录（数字文博授权）**：页面跳到 `https://h5.shuziwenbo.cn/login?from=modou&target=<本页地址>`，登录成功后带 `?sz_t=<token>_<uid>` 回来；页面把它交给 `POST /api/login`，服务器用数字文博的用户信息接口校验，通过后发一个 30 天的会话 cookie（`gd_sid`）。`GET /api/me` 查当前账号，`POST /api/logout` 退出。
  - 登录时，这台设备上还没归属的心愿和灯会归到账号名下；之后换设备登录，`/api/state` 的 `my` 字段会带回账号名下还在展示期的心愿和长明灯，页面自动补齐。
  - 只保存 uid、昵称、头像地址，不保存 token 和手机号。
  - 会话在 cookie 里，所以只有页面和接口同源时（`guandi.shdaex.com`）才显示登录入口；GitHub Pages 上的页面没有登录。
  - 测试时设 `GUANDI_MOCK_LOGIN=1`，`sz_t=mock_<昵称>_<uid>` 不经校验直接登录。线上不要开。
- **心愿墙**：`POST /api/wishes` 挂牌，`POST /api/wishes/:id/fulfill` 还愿，`DELETE /api/wishes/:id` 取下。到期时间由服务器按档位算。
- **孔明灯 / 长明灯**：`POST /api/lanterns`。
- **页面取数**：`GET /api/state` 返回还在展示期的心愿、最近放飞的灯、还亮着的长明灯。
- **付费意向**：`POST /api/pay` 记录弹出 / 点支付 / 体验 / 取消。
- **敏感词**：`badwords.txt` 词库，外加拦截链接、长数字、联系方式。被拦的内容记在 `rejected` 表里。改词库后 `kill -HUP <pid>` 重新加载。
- **限流**：每台设备每小时 6 条心愿、12 盏灯；每个 IP 每分钟 240 次请求。

## 后台

打开 `https://guandi.shdaex.com/admin`，输入后台密钥（`ADMIN_KEY`，本机部署时存在 `server/data/admin.key`）。

- **概览**：累计数、各付费项的意向汇总、最近 30 天按天的进庙设备数、心愿、灯和付费弹窗数据。
- **心愿 / 灯**：全部内容，可以隐藏或恢复。用户自己取下的不能恢复。
- **被拦截**：被敏感词拦下、没有发布的内容。
- **用户**：登录过的用户。

页面代码在 `server/admin.html`，接口在 `/api/admin/*`，密钥放在 `X-Admin-Key` 请求头里。密钥连错 10 次，这个 IP 十分钟内不能再试。

命令行也能看：

```bash
curl -H "X-Admin-Key: $ADMIN_KEY" http://127.0.0.1:8742/api/stats
```

## 前端怎么连

页面默认调同源的 `/api`。连不上就自动退回纯本机模式（心愿墙和满天灯用示例数据）。
前端和接口不同源时（比如页面在 GitHub Pages），用 `?api=https://你的域名` 或在页面里设 `window.GUANDI_API`。
GitHub Pages 是 HTTPS，接口也必须是 HTTPS，否则浏览器会拦。

## 还没做

- 真支付（需要公众号、商户号、备案域名）。
- 付费档位目前不校验是否真的付了钱：假付费阶段任何人都能挂金牌。接支付时要在服务器校验订单。
- 敏感词库只是起步用的小词库，正式上线前要换成完整词库或接审核接口。
- 匿名 ID 可以伪造，限流主要靠 IP。
- 登录目前不是必须的：不登录也能挂牌、放灯。要改成“发布前必须登录”，在服务器 `/api/wishes`、`/api/lanterns` 里判断 `uid` 即可。
