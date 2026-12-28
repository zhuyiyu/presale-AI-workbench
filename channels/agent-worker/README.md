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
- Reconnect/backoff for network failures and 409 lease conflicts; catalog renewal retries back off
  from `WB_AGENT_BACKOFF_BASE_MS`, double on consecutive failures to `WB_AGENT_BACKOFF_MAX_MS`,
  and reset after a success (default failure waits 0.5, 1, 2, 4, 8, 10, 10 seconds, then the normal
  20s interval). Renewal runs independently from task processing, so long model reasoning does not
  block catalog renewal, take, heartbeat, or shutdown cancellation.
- All model requests follow the server-authorized task model: a non-empty `wb_model` or `wbModel`
  field is used as-is, including valid models not present in the advertised catalog. If both fields
  are present and differ, or an explicit field is blank/invalid, the worker returns a generic error
  without contacting the model. Only legacy tasks with both fields absent fall back to the advertised
  default `WB_MODEL`. `WB_LEARNING_MODEL` is an optional additional catalog model id only; it never
  overrides the task's authorized model.
- Daily-learning single card generation caps its configured timeout at 55000 ms (covering the model
  request and response body read), staying below the server 60s deadline even if a higher value is
  configured. Normal chat and article Q&A continue to use the task timeout.
- When `WB_AGENT_HEALTH_FILE` is set, the worker clears stale state at startup and writes a fresh
  epoch-millisecond marker after each successful registration, renewal, or 409 re-registration. The
  optional Compose worker healthcheck reads this marker and reports only recent relay registration
  freshness, not model availability.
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
- `WB_LEARNING_MODEL`: optional additional model id advertised in the catalog (never a forced
  override; task `wb_model`/`wbModel` always wins).
- `WB_AGENT_INSTANCE_ID`: 16-64 chars of `A-Za-z0-9._-`; otherwise a random id is generated per start.
- `WB_AGENT_NAME` (default `workbench-agent`), `WB_AGENT_DISPLAY_NAME` (default `个人 Agent`),
  `WB_AGENT_DRIVER` (default `openai-compat`), `WB_AGENT_HOST` (optional).
- `WB_AGENT_HEARTBEAT_INTERVAL_MS` (10000), `WB_AGENT_CATALOG_INTERVAL_MS` (20000),
  `WB_AGENT_TASK_TIMEOUT_MS` (120000), `WB_AGENT_LEARNING_TIMEOUT_MS` (capped at 55000),
  `WB_AGENT_POLL_WAIT_MS` (15000), `WB_AGENT_RELAY_TIMEOUT_MS` (15000),
  `WB_AGENT_BACKOFF_BASE_MS` (500), `WB_AGENT_BACKOFF_MAX_MS` (10000).
- `WB_AGENT_HEALTH_FILE`: optional marker path for the Compose worker healthcheck (Compose sets
  `/tmp/wb-agent-worker.health` on its writable tmpfs).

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
# A clean source export does not contain gitignored build outputs; build first so the Dockerfile
# can copy apps/api/dist/server.mjs and apps/web/dist into the image.
npm run build
docker compose -f deploy/compose.v3.example.yaml --profile agent-worker up -d --build
```

The default `docker compose up` does not start the worker. If `WB_RELAY_PORT=8081` is enabled,
set `WB_AGENT_RELAY_BASE_URL=http://workbench-v3:8081` for the worker service. Keep any published
relay port bound to loopback/Tailnet only. Inside the image the executable entry is
`/app/channels/agent-worker/worker.mjs` (`node /app/channels/agent-worker/worker.mjs`).

Compose overrides the worker healthcheck (the server keeps its own `/health` probe) to verify the
freshness of the `/tmp/wb-agent-worker.health` marker written by the worker after successful relay
registration/renewal. The threshold allows the catalog interval, relay request timeout, and max
backoff with margin. It fails when the marker is missing or stale, opens no ports, stores no
credentials, and means recent relay registration only — not that the configured model is reachable.

## Notes and limits

- Daily learning in V3 requires the owner super-admin account to enable `hostMemory` or `hostDocs`
  in its AI policy so the task keeps `learning_generate` capability; the worker still declares no
  host capabilities and only sends the provided messages to the model.
- This worker does not implement host memory/docs/tools or structured suggestions; unsupported
  features remain disabled by the declared capabilities.
- Missing required environment prints a configuration error naming only missing variables and exits
  with code 2 (no secrets printed). On SIGINT/SIGTERM it aborts in-flight work and releases its lease.
