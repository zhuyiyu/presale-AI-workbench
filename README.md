# Presale AI Workbench · 售前工作台

[English](README.en.md) · [下载 Windows 便携版](https://github.com/zhuyiyu/presale-AI-workbench/releases/download/v0.1.0/presale-ai-workbench-v0.1.0-win-x64-portable.zip) · [Linux 和 Docker](#linux-和-docker) · [全部版本](https://github.com/zhuyiyu/presale-AI-workbench/releases)

做 ICT 售前，手上经常同时跟着几个项目。周五要交方案，厂商的报价还没回。如果待办里只记了周五的截止日期，等到那天再催就晚了。

我给自己做了这个工作台，把**什么时候交付**和**什么时候该跟进**分开记。方案周五交，报价周三催。周三打开「今日聚焦」，就能在「等待与跟进」里看到这件事，旁边还留着周五的截止日期。

你也可以让自己的 AI 助手把会议纪要整理成待办。工作台默认先把建议列给你看，确认后再更新项目。

![今日聚焦示例，左侧是今天的重点和等待跟进的事项，右侧是日程、项目概况和 AI 助手](docs/today.png)

## 第一次打开，先试哪一步？

Windows 用户下载上面的 x64 便携包，解压后双击 `start.bat`，浏览器会自动打开 [本机工作台](http://127.0.0.1:8080/)。包里带了 Node.js，不用另装 Docker。还没接 AI 助手，也可以先管项目和待办。

- **想先看看效果**，选「载入演示数据体验」。在「等待与跟进」里找到等厂商报价的任务，点「跟进」改一次日期。再展开右侧的「待确认建议」，试着确认一条待办，看看它出现在哪个项目里。体验完可以清空演示数据。
- **已经有项目台账**，选「导入历史记录」。如果用的是 Excel，先按工作台的模板整理成 CSV，预览新增和冲突项，再确认合并。已有工作台 JSON 也可以导入。[查看迁移步骤](docs/migration.md)
- **想从零开始**，选「从 0 开始 · 新建项目」。挑一个正在跟的项目，记下下一步要做的事。需要别人回复的，填上等谁、哪天再问。

## 几个项目一起跟，平时怎么用？

早上打开「今日聚焦」，把今天最想做完的几件事放进 TOP 3。要开会、做方案交流，先看右边的时间轴。逾期的任务、过了跟进日还没处理的事项，以及临近截止却没有待办的项目，都会在「需要留意」里列出来。这些提醒在本地计算，不用调用模型。

项目多了，可以在表格里一起看进展，也可以切到「阶段看板」。写技术标时，从材料准备跟到评标结果。做 POC 时，按环境准备、测试验证、结果沟通往下走。项目和子任务都能写 Markdown 文档，改过的版本可以回看。其他工作也可以选「通用项目」。

下班前，打开「下班总结」。今天没写完的方案可以顺延到明天，已经发给客户、等对方确认的事项可以转为等待，约好下次跟进的日期。到周五写周报时，打开「周月复盘」就能对照这周的完成情况和项目进展。

## 让自己的 AI 助手帮忙更新项目

比如，开完会后，你可以把这段话发给已经接好工作台的助手。

> 园区网络升级项目，客户确认周五看新版方案。厂商报价还没回，周三我再催一次。帮我把这两件事分开记，放进待确认建议里。

回到工作台，展开「待确认建议」，核对项目、跟进日和截止日期。日期理解错了，可以先改再确认。

工作台通过 **Skill + CLI** 跟个人助手协作。Skill 告诉助手怎么查项目、提建议，CLI 负责读写工作台。需要助手能执行本地命令，无需另起 MCP 服务，也不用把模型 API Key 填进工作台。

1. 在「设置 → 外部助手接入」生成专用令牌。即使本机网页免登录，助手也需要单独授权。令牌请保存在本机，别发到对话里。
2. 使用 WorkBuddy 时，按[接入指南](docs/workbuddy-quickstart.md)导入便携包里的 Skill 压缩包，并指定 `cli\wb.cmd` 的位置。其他支持本地技能的助手可以使用[仓库里的 Skill](skills/presale-ai-workbench/)。
3. 先问一句「我今天有哪些事要跟进？」对照工作台确认能读到数据，再试上面的会议记录。

目前已验证 Skill 脚本和 CLI 的读写流程，WorkBuddy 桌面客户端的导入流程还没实测。想直接在工作台右侧聊天，需要另配 [Relay 消息通道](channels/PROTOCOL.md)。

## 数据放在哪里？

工作台用 SQLite 保存数据。Windows 便携版和 Linux 原生版默认保存在工作台目录下的 `data/`，换版本前请先备份。你可以在「设置 → 备份与迁移」导出 JSON，或把项目资料导出成方便阅读的 Markdown 文件。

敏感项目可以限制跨项目引用，也可以从全局 AI 对话中排除。外部助手拿到令牌后仍能读取和导出工作台数据，请只授权给可信的助手。直写默认关闭。[查看权限说明](docs/security.md)

常用的投标平台、厂商资料库和内部系统，可以自己加到「应用导航」里，不用时可在设置中隐藏。[思源笔记同步和新闻阅读器](plugins/README.md)按需开启。

## Linux 和 Docker

### Linux 原生运行

安装 Node.js 22.14 或更高版本，下载 [Linux 压缩包](https://github.com/zhuyiyu/presale-AI-workbench/releases/download/v0.1.0/presale-ai-workbench-v0.1.0-linux.tar.gz)，解压后在目录里运行 `./start.sh`。也可以从源码启动。

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
./deploy/start.sh
```

### Docker

镜像支持 Linux AMD64 和 ARM64。下面的命令只向本机开放端口，数据和备份分别保存在两个卷里。

```bash
docker run -d --name presale-wb -p 127.0.0.1:8080:8080 \
  -v presale-data:/data -v presale-backups:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.1.0
docker exec presale-wb cat /data/.wb-login
```

打开 [本机工作台](http://127.0.0.1:8080/)，用第二条命令显示的口令登录。需要通过局域网或反向代理访问时，请先阅读[安全配置](docs/security.md)。

<details>
<summary>从源码使用 Docker Compose</summary>

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench/deploy
docker compose up -d
docker compose exec workbench cat /data/.wb-login
```

</details>

## 开发与许可

核心服务使用 Node.js 原生 HTTP 和 SQLite，无需安装额外的 npm 运行时依赖。[应用源码](app/) · [命令行工具](cli/) · [部署脚本](deploy/) · [Apache-2.0 许可证](LICENSE)
