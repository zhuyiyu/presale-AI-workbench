# Optional Plugins（可选附加插件）

核心工作台零外部依赖、零 Python 依赖即可完整运行。以下扩展模块默认**关闭**，按需启用，不影响主流程：

## 1. 思源笔记双向同步（`plugins/siyuan-sync/`）
- 通过本地定时脚本 `siyuan-timer.mjs` 与思源笔记进行项目、待办、随手记与文档正文双向同步；工作台容器本身不持有思源令牌。
- 环境变量：`WB_ORIGIN`、`WB_CONFIG_DIR`、`SIYUAN_BASE_URL`、`SIYUAN_NOTEBOOK_ID`、`SIYUAN_PARENT_PATH`、`SIYUAN_ROOT_ID`（已有专用目录的文档 ID）。在 `WB_CONFIG_DIR` 下分别保存 `login`（工作台口令）和 `siyuan-token`（思源令牌），仅本人可读。启用工作台口令后手动执行 `node plugins/siyuan-sync/siyuan-timer.mjs`。请先用独立测试笔记本验证。

## 2. 新闻阅读器（`plugins/news-reader/`）
- 设置 `WB_ENABLE_NEWS=true`（及可选 `NEWS_DIR=./news-feed`）启动工作台即可开启新闻导航与 `/api/news/*` 路由。
- 可选采集脚本 `collect.py`（需 Python 3.10+）支持从 RSS 源拉取文章到本地 `NEWS_DIR`。
