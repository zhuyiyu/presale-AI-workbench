# Personal Workbench V3.0 Desktop Client (Tauri v2)

一套源码通过双 Cargo Feature 产出两款 Windows 客户端：

1. **云同步轻量版（`--features cloud-thin`，~8 MB）**：
   - 启动即在桌面右下角亮出 360×560 悬浮待办（支持 `Win+D` 桌面层驻留与图钉置顶、收起 48×48 悬浮球），关闭主窗口隐藏到托盘。
   - 首次连接输入服务器地址与个人访问密钥（`wba_*`，scope `widget:rw`），支持断网离线缓存与联网 FIFO 队列自动回放。
2. **开源纯单机离线版（`--features standalone-sidecar`，~40 MB）**：
   - 内置官方 `node.exe`（Node 22）+ 单文件后端 `server.mjs` + 静态前端 `web/`，以 `CREATE_NO_WINDOW`（彻底无黑框）在 `127.0.0.1` 随机端口自动拉起本地 SQLite 服务，100% 断网零服务器完整可用。

## 快捷键与系统能力
- `Alt+Shift+W`：全局切换显示 / 隐藏悬浮待办；
- 开机自启：通过 `tauri-plugin-autostart` 写入当前用户 `HKCU` 注册表，**零管理员 UAC 弹窗**；
- 退出托盘时单机版会自动终止 Sidecar 进程安全关闭 WAL。
