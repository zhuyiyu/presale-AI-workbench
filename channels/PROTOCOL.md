# Relay Protocol v1（右侧栏个人 Agent 通道协议）

工作台本身**不保存任何大模型 API Key**。如果你希望在网页右侧聊天栏直接与自己的个人 Agent（如 Hermes、OpenClaw 或自建 A2A/HTTP Agent）对话，只需实现以下 3 个轻量 HTTP 端点即可接入 `app/relay.mjs`：

## 鉴权
所有请求携带头：`Authorization: Bearer <WB_AGENT_KEY>`（与工作台 Relay 侧 `agent` 密钥一致）。

## 端点契约
1. **`POST /take`**（长轮询领取一条待处理对话任务）
   - 无任务返回 `204 No Content`；有任务返回 `200 JSON`：`{ id, session, messages, wb_model?, wb_reasoning? }`。
2. **`POST /reply`**（回传处理结果）
   - 请求体：`{ id, session, text }`（纯文本或 Markdown 回复），成功返回 `200`。
3. **`POST /catalog`**（可选，上报当前 Agent 可用模型列表）
   - 请求体：`{ defaultModel, models: [{ id, label, group, tags }] }`。

## 参考实现
- **Hermes 适配器**：见 `channels/hermes/`（`worker.py` + `workdashboard/adapter.py`），通过环境变量 `WB_RELAY_BASE_URL`、`WB_MODEL_BASE_URL`、`WB_MODEL`、`WB_MODEL_KEY` 配置。
- **通用 Agent 桥接示例**：见 `channels/agent-bridge-example/bridge.mjs`（纯 Node 22，可对接接收 session/messages 并返回 reply 文本的 HTTP Agent）。
