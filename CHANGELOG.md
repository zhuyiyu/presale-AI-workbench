# Changelog

## 0.4.5

- 修复 Windows Release 打包检查 `runtime-manifest --check` 误报：严格探测 `docker compose version`（识别 exit 0 通用 Docker CLI 假 shim），仅在 Docker/Compose 插件明确缺失时跳过展开并打印 SKIP 说明；插件可用时配置错误与探测超时等异常仍硬失败，`--env-file` 改用跨平台临时空文件。
## 0.4.4

- 修复 Windows Release 新闻采集状态与快照读写编码：统一显式使用 UTF-8，避免 Windows 默认 cp1252 读取中文状态报 charmap 错而误判状态损坏。
- 修复 Windows 知识库草稿回读 404：草稿路径校验兼容反斜杠分隔符，同时保留根目录前缀与 realpath 防路径穿越保护。

## 0.4.3

- 修复 Windows Release 新闻采集阻断：采集器移除 `lxml` 强依赖改用标准库解析（兼容 GBK/GB2312/GB18030 声明编码与 UTF-8 BOM），`PIL`/`requests` 缺失时优雅回退。
- 修复 Windows API 测试在 `ok 148` 后挂死：新增子进程 IPC 优雅停止通道、有界子进程与 SSE 等待、临时目录清理重试及构建前 `dist` 按需构建，API 测试启用 120 秒超时与强制退出保护。

## 0.4.2

- 修复 Windows Release 流水线阻塞：新闻采集器跨平台文件锁（POSIX fcntl / Windows msvcrt），Docker Compose 可用性探测与配置错误硬失败分离，修复 worker 测试子进程退出等待挂死并补充 60 分钟构建超时。
- 固定资讯刷新契约测试时钟到新闻窗口外，消除北京时间窗口时段对 CI/Release 的时段性阻塞。

## 0.4.1

- 修复侧边栏助手通道状态不同步：首次连接/重连回读权威状态，SSE `ai.channel_status` 与 20 秒离线自愈轮询保持连接状态及时刷新。
- 修复单机版本机验证持久化：已批准 CLI 路径与验证状态在重启后保留（无明文密钥），并实时校验可执行文件存在且可执行；CLI 卸载后不再误报在线。
- 合并后台通道回读请求，避免 SSE 广播与手动测试回读互相覆盖或吞掉同配置手动测试回执。
