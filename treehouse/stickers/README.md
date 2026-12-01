# 表情包素材（已改为后台上传管理）

表情包素材库已从「静态目录扫描」改为「后台上传 + 数据库存储」：图片字节存入 `treehouse_files` 表，系列与归属关系存在 `treehouse_sticker_series` / `treehouse_stickers` 表，由后端 `/api/stickers` 与 `/api/admin/sticker-*` 接口读写。

- 入口：树屋后台（`/treehouse/admin.html`）登录后右下角「表情包管理」，或浏览器直接打开 `/treehouse/stickers-admin.html`（需管理员登录）。
- 本静态目录不再参与素材读取，仅作历史占位保留。