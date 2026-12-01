# 表情包素材目录（上架规则）
- original/：原始形象库，放透明底 PNG，文件名随意，按文件名排序展示。
- series/每个子目录 = 一个系列，目录名建议「序号-系列名」（如 03-日常问候），前端会去掉前面的序号作为系列标题。
- 系列目录里放 cover.png 作封面（没有就用第一张），其余 PNG 为表情。
- 新增素材只需放文件，无需改代码；接口 /api/stickers 会自动扫描，/api/stickers/zip?target=series/系列目录名 自动打包下载。
- 支持 png/jpg/webp/gif/apng/avif。