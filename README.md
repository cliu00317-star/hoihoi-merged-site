# 嗨嗨 HoiHoi · 合并站点

把「HoiHoi 嗨嗨 介绍页」与「嗨嗨奇妙屋」两个项目合并为一个完整站点：先看介绍页，页面底部通过「访问嗨嗨奇妙屋」按钮进入树屋互动页。

## 目录结构

```
.
├── index.html          # 介绍页（原 HoiHoi 介绍页构建产物 + 底部新增入口 CTA）
├── assets/             # 介绍页 JS / CSS
├── images/             # 介绍页图片
├── videos/             # 介绍页视频
├── audio/              # 介绍页音频
└── treehouse/          # 嗨嗨奇妙屋（Vite + React 构建产物）
    ├── index.html      # 树屋互动页（左上角新增「← 介绍页」返回入口）
    ├── admin.html      # 树屋主理人后台（原 /admin 路由的静态等价入口）
    ├── assets/         # 奇妙屋 JS / CSS / 图片
    ├── bgm/            # 奇妙屋背景音乐
    └── hat-transparent.png
```

## 页面关系

- 访问 `index.html` → 介绍页，向下滚动到底部 → 点击「访问嗨嗨奇妙屋」→ 进入 `treehouse/index.html`
- 奇妙屋页左上角「← 介绍页」→ 返回介绍页
- 奇妙屋左上角齿轮图标 → `treehouse/admin.html`（后台，需原后端支持）

## 本地预览

在本目录下启动任意静态服务器（不要直接双击 file:// 打开，视频与模块脚本需要 http 环境）：

```bash
python3 -m http.server 8080
# 浏览器打开 http://127.0.0.1:8080/index.html
```

## 部署

整个目录原样上传到任意静态托管（Nginx / 对象存储 / Vercel / Netlify / GitHub Pages 均可），入口为 `index.html`。
所有资源使用相对路径，放在域名根目录或任意子目录（如 `/hoihoi/`）都能正常打开。

Nginx 示例：

```nginx
location / {
    root /var/www/hoihoi;
    index index.html;
    try_files $uri $uri/ /index.html;
}
```

## 关于原奇妙屋的后端接口

原项目是 Express + Supabase 的全栈应用，前端会请求同源的 `/api/events`、`/api/media`、`/api/showcases` 等接口：

- 小动物对话、楼层导航、投影、壁炉、背景音乐等纯前端互动：不受影响，正常使用
- 活动回顾、灵感墙投稿、投影素材、后台管理：依赖原后端数据，静态部署下这些列表会为空（页面不会报错）

如需恢复这些数据功能，需要把原项目的 `server/` 一并部署，并把前端请求指向该后端。

## 本次改造点

1. 介绍页 `index.html` 末尾注入 CTA 区块（自动挂到原 footer 之前），按钮指向 `./treehouse/index.html`
2. 奇妙屋构建配置改为 `base: './'`，使构建产物可部署到任意子目录
3. 奇妙屋 public 资源引用改为 `import.meta.env.BASE_URL` 相对路径（BGM、魔法帽图）
4. 奇妙屋后台路由判断兼容子目录（`/admin`、`treehouse/admin.html` 均可）
5. 奇妙屋页面左上角新增「← 介绍页」返回按钮
