# 扩列圈

按兴趣标签和同城找搭子的扩列网站：每个人填自己的扩列卡，系统按兴趣/城市/关键词推荐，
**双方都点「想认识」后才互相显示微信号**。另有世界频道（先免费），禁止脏话、手机号、网址、微信号和广告。

## 功能

- 建扩列卡：昵称、城市（只显示城市）、兴趣标签（多选，最多 6 个）、自我介绍、微信号（默认隐藏）
- 发现页：同城筛选、兴趣筛选、关键词搜索、随机刷卡；「想认识」/「跳过」/拉黑/举报
- 互选后才显示微信号，可一键复制；「想认识你」列表、已匹配列表
- 编辑 / 下架 / 删除自己的卡；被 3 人举报自动下架
- 介绍和世界频道服务端过滤：链接、手机号、微信号等联系方式、脏话、广告引流都会被拒绝
- 世界频道：所有建卡用户可发评论（200 字内），可举报评论（3 人举报隐藏）
- 无注册密码：浏览器本地设备令牌识别用户（服务端只存令牌哈希），换设备需重新建卡
- 基本频率限制防刷（发言每分钟 5 条等）

## 本地运行

需要 Node.js 18+。

```bash
cd kuo-lie-quan-app
npm start          # 默认 http://localhost:3000，数据存本地 data.json
npm test           # 跑集成测试（26 项）
```

本地不设 `DATABASE_URL` 时数据存 `data.json` 文件（已 gitignore）。
连 Postgres 时：`DATABASE_URL=postgres://... npm install && npm start`（需先装 `pg` 依赖）。

## 部署到 Render（免费版）

> ⚠️ Render 免费版文件系统**不持久**，重启/休眠后本地文件会丢，所以正式部署必须用 Postgres 存数据。
> 本应用已支持：设置 `DATABASE_URL` 后自动用 Postgres（单表 `kv_state` 存全部状态，适合小范围试用）。

### 方式一：Blueprint 一键部署（推荐）

1. 把本目录推到一个 GitHub 仓库。
2. 打开 [Render](https://render.com)，用 GitHub 登录。
3. 点 **New → Blueprint**，选择该仓库，Render 会读取 `render.yaml`，
   自动创建一个免费 Web Service + 一个免费 Postgres，并把 `DATABASE_URL` 注入。
4. 等部署完成，得到 `https://kuo-lie-quan.onrender.com` 这样的网址，发给朋友即可。

### 方式二：手动创建

1. Render 里先 **New → PostgreSQL**（Free），记下 Internal Database URL。
2. 再 **New → Web Service**（Free），选仓库，Build Command 填 `npm install`，
   Start Command 填 `npm start`。
3. 在 Web Service 的 Environment 里加 `DATABASE_URL` = 上面的数据库地址。

### 免费版注意事项

- 免费 Web Service 闲置约 15 分钟会休眠，下次打开要等约 1 分钟唤醒。
- 免费 Postgres 有有效期（目前为创建后一段时间，到期需升级或迁移），到期前注意备份/迁移数据。
- 服务器在国外，国内打开可能偏慢；先小范围试用验证需求，再考虑国内服务器。
- 数据量大了以后，建议把 `kv_state` 整表存取改成正规分表（profiles/likes/messages 等）。

## 文件清单

| 文件 | 说明 |
|---|---|
| `server.js` | 后端（Node 标准库，仅 `pg` 一个依赖），含 API、过滤、频率限制 |
| `public/index.html` | 前端单页（移动端优先，中文界面） |
| `package.json` | 启动/测试脚本，`pg` 依赖 |
| `render.yaml` | Render Blueprint：免费 Web + 免费 Postgres |
| `test.js` | 集成测试：建卡、互选显示微信号、单方面不显示、世界频道过滤、举报下架等 |
| `.gitignore` | 忽略 `node_modules/`、`data.json`、`.env` |

## 测试结果（2026-12-19 本地）

`npm test` 共 **26 项全部通过**：建卡与介绍联系方式拦截、同城/兴趣筛选、发现页不显示微信号、
单方面喜欢不显示微信号、互选后显示并可出现在已匹配列表、世界频道拦截手机号/网址/微信号/脏话/广告、
3 人举报自动下架、拉黑、下架/删除自己的卡。首页与 `/healthz` 正常返回。
