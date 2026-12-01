# AGENTS.md

## 项目概述
「嗨嗨 HoiHoi 合并站点」：把 HoiHoi 介绍页与「嗨嗨奇妙屋」树屋互动页合并为单一站点。入口 `index.html`，底部可进入 `treehouse/index.html`；`treehouse/admin.html` 为后台管理页（需后端 API）。`server.js` 同时承担静态文件服务与 `/api/*` 后台接口。

## 技术栈
- 前端：原生 HTML/CSS/JS 静态产物（介绍页 assets/；奇妙屋为 Vite + React 构建产物，位于 treehouse/）
- 后端：Node.js 原生 `http` 模块单文件服务（`server.js`），无框架
- 依赖：`pg`（PostgreSQL）、`busboy`（上传解析）
- 包管理器：**npm**（用户明确要求保持 npm，不迁移 pnpm）
- 运行时：Node.js 24（`.coze requires = ["nodejs-24"]`）

## 目录结构
```
.
├── index.html          # 介绍页入口（底部 CTA → treehouse/index.html）
├── assets/ images/ videos/ audio/   # 介绍页资源
├── treehouse/          # 奇妙屋（含 index.html、admin.html、stickers-admin.html、assets/、bgm/）
├── server.js           # 静态服务 + API（含 Postgres schema 建表、会话、上传）
└── scripts/
    ├── build.sh        # npm install --omit=dev
    └── start.sh        # DEPLOY_RUN_PORT 下发 → node server.js
```

## 关键入口 / 核心模块
- `server.js`：唯一后端入口。
  - 端口：`DEPLOY_RUN_PORT || PORT || 5000`，绑定 `0.0.0.0`。
  - 数据库：`DATABASE_URL` 未设置时 `pool = null`，所有 `/api/*` 返回 503 `数据库未配置`，静态页不受影响；设置后启动时幂等建表（admin_users / admin_sessions / treehouse_events / treehouse_files / treehouse_media / treehouse_showcases / treehouse_sticker_series / treehouse_stickers）。
  - API 清单：`GET/POST /api/events`、`PUT/DELETE /api/events/:id`、`GET /api/media`、`GET /api/showcases`、`GET /api/files/:id`、`GET /api/stickers`、`GET /api/stickers/zip?target=`；管理端 `GET /api/admin/status`、`POST /api/admin/setup|login|logout`、`GET /api/admin/me`、`GET/POST /api/admin/showcases`、`POST /api/admin/showcases/media`、`PUT/DELETE /api/admin/showcases/:id`、`POST /api/admin/media`、`POST /api/admin/media/reorder`、`DELETE /api/admin/media/:id`、表情包 `GET /api/admin/stickers`、`POST /api/admin/sticker-series`（含 `/reorder`、`/:id/cover`、`/:id` PUT/DELETE）、`POST /api/admin/stickers/upload|reorder`、`/:id` PUT/DELETE。
  - 表情包存储：图片字节存 `treehouse_files`（`/api/files/:id` 访问），系列/归属在 `treehouse_sticker_series`（series_id 为 null 表示原始形象库）与 `treehouse_stickers`；后台管理页 `treehouse/stickers-admin.html`，前台 `/api/stickers` 返回结构兼容旧静态目录（original.files[].url / series[].id/title/count/cover/files），故 treehouse/index.html 无需改动。
- 鉴权：cookie 会话（`treehouse_sid`，HttpOnly），密码 scrypt 加盐，登录 8 次/10 分钟限流。

## 运行与预览
- 安装：`bash ./scripts/build.sh`（等价 `npm install --omit=dev`）
- 启动：`DEPLOY_RUN_PORT=5000 node server.js`（或 `bash ./scripts/start.sh`）
- 预览：`project_type = "web"`、`preview_enable = "enabled"`，`.preview` 端口 5000，服务绑定 `0.0.0.0`，对外只暴露 5000（禁止 hardcode 到代码）。
- 验证：静态页 `curl http://127.0.0.1:5000/index.html` 应 200；API 需 `DATABASE_URL` 可用才返回业务数据。
- `.coze` 部署：build=`bash ./scripts/build.sh`、run=`bash ./scripts/start.sh`、deps=`["git"]`；`[deploy.profile] kind="service" flavor="web"`。

## 用户偏好与长期约束
- **包管理保持 npm，禁止迁移 pnpm**。
- `DATABASE_URL` 由外部环境配置（沙箱 shell 未见注入）；不得删除/覆盖该变量，**不得把其值写入任何文件**。
- 端口约束：预览固定 5000，9000 为系统保留端口。

## 常见问题和预防
- `503 {"error":"数据库未配置"}`：`DATABASE_URL` 未注入 → pool 为 null，API 不可用；静态页仍正常。定位时先确认环境变量是否注入，不是代码 bug。
- 部署构建失败 `npm error Exit handler never called!`：`build.sh` **不要硬编码 `--registry`**（如 `https://registry.npmjs.org`），否则会绕过平台注入的镜像配置（本地 npm 默认 registry 是 npmmirror），构建沙箱直连公网官方源失败时 npm 会以该错误崩溃而非报网络错误。npm 默认 `replace-registry-host=npmjs` 会自动把 lockfile 中 npmjs.org 的 tarball 地址替换为配置镜像，无需改动 lockfile。
- 直接双击 `file://` 打开页面会导致视频/模块脚本失败，需经 HTTP 服务访问。

## GitHub 自动同步
- 本项目的 GitHub 远端仓库：https://github.com/cliu00317-star/hoihoi-merged-site （main 分支，public）
- 每次完成任何代码/文件修改后（包括你自己修复问题、迭代功能），必须立即执行：git add -A && git commit -m "<一句话说明改了什么>" && git push origin main
- 推送失败时（如远端有新提交），先 git pull --rebase origin main 再重试一次，仍失败则如实报告错误原文，不要静默跳过
- 不要把任何密钥、连接串、DATABASE_URL 的值写进仓库文件
- 禁止使用 git push --force 或任何破坏性操作