# Independent Agent Worker (V3 relay protocol 1.1)

`channels/agent-worker/worker.mjs` is a standalone Node 22 process (built-ins only, no Python/Hermes
runtime) that connects a user-configured OpenAI-compatible model service to the public V3 relay.
It is outbound-only, opens no listening port, and is optional: without configuration the server
and all other features work unchanged.

## Supported behavior

- Protocol 1.1 registration with stable instance ID, `agent` metadata, explicit capabilities, and
  periodic catalog renewal. Capabilities are declared honestly: `memory: false`, `hostDocs: false`,
  `structuredOutput: false` (text-only chat, article Q&A, and daily-learning card generation).
- Long-poll `/take`, `/heartbeat` during work (including tasks longer than the 40s watchdog),
  cancel handling with model request abort and no late reply, and sanitized fast `/reply` errors.
- Reconnect/backoff for network failures and 409 lease conflicts; catalog renewal retries with backoff.
- Daily-learning single card generation: uses `WB_LEARNING_MODEL` when set, defaults to the task
  model, and enforces a 55s model timeout (configurable, keep below the server 60s deadline).
- Credentials are isolated: `WB_AGENT_KEY`/`WB_RELAY_AGENT_TOKEN` only go to the relay as Bearer;
  `WB_MODEL_KEY` only goes to the model endpoint as Bearer. Tokens, keys, URLs, paths, prompts, and
  message contents are never logged or echoed in error replies.

## Environment

Required:

- `WB_RELAY_BASE_URL`: relay base URL without trailing slash.
  - Single-port mode (`WB_RELAY_PORT` empty): `http://127.0.0.1:18097/api/relay`
  - Dedicated relay port (`WB_RELAY_PORT=8081`): `http://127.0.0.1:8081` (or mapped loopback port)
- `WB_AGENT_KEY` (or `WB_RELAY_AGENT_TOKEN`): same token as server `WB_RELAY_AGENT_TOKEN`.
- `WB_MODEL_BASE_URL`: OpenAI-compatible base URL; worker calls `<base>/chat/completions`.
- `WB_MODEL`: default model id advertised in the catalog and used for chat/article Q&A.

Optional:

- `WB_MODEL_KEY`: model service API key (omit for keyless loopback model servers).
- `WB_LEARNING_MODEL`: model override for daily-learning cards (also added to catalog models).
- `WB_AGENT_INSTANCE_ID`: 16-64 chars of `A-Za-z0-9._-`; otherwise a random id is generated per start.
- `WB_AGENT_NAME` (default `workbench-agent`), `WB_AGENT_DISPLAY_NAME` (default `个人 Agent`),
  `WB_AGENT_DRIVER` (default `openai-compat`), `WB_AGENT_HOST` (optional).
- `WB_AGENT_HEARTBEAT_INTERVAL_MS` (10000), `WB_AGENT_CATALOG_INTERVAL_MS` (20000),
  `WB_AGENT_TASK_TIMEOUT_MS` (120000), `WB_AGENT_LEARNING_TIMEOUT_MS` (55000),
  `WB_AGENT_POLL_WAIT_MS` (15000), `WB_AGENT_BACKOFF_BASE_MS` (500), `WB_AGENT_BACKOFF_MAX_MS` (10000).

## Start on host

```sh
WB_RELAY_BASE_URL=http://127.0.0.1:18097/api/relay \
WB_AGENT_KEY="$WB_RELAY_AGENT_TOKEN" \
WB_MODEL_BASE_URL=http://127.0.0.1:8000/v1 \
WB_MODEL_KEY="<your-model-key>" \
WB_MODEL="<model-id>" \
node channels/agent-worker/worker.mjs
```

## Start with Docker Compose

Set `WB_RELAY_AGENT_TOKEN`, `WB_MODEL_BASE_URL`, `WB_MODEL_KEY`, and `WB_MODEL` in an untracked
`.env` (or environment), then enable the optional profile:

```sh
docker compose -f deploy/compose.v3.example.yaml --profile agent-worker up -d --build
```

The default `docker compose up` does not start the worker. If `WB_RELAY_PORT=8081` is enabled,
set `WB_AGENT_RELAY_BASE_URL=http://workbench-v3:8081` for the worker service. Keep any published
relay port bound to loopback/Tailnet only. Inside the image the executable entry is
`/app/channels/agent-worker/worker.mjs` (`node /app/channels/agent-worker/worker.mjs`).

## Notes and limits

- Daily learning in V3 requires the owner super-admin account to enable `hostMemory` or `hostDocs`
  in its AI policy so the task keeps `learning_generate` capability; the worker still declares no
  host capabilities and only sends the provided messages to the model.
- This worker does not implement host memory/docs/tools or structured suggestions; unsupported
  features remain disabled by the declared capabilities.
- Missing required environment prints a configuration error naming only missing variables and exits
  with code 2 (no secrets printed). On SIGINT/SIGTERM it aborts in-flight work and releases its lease.
