#!/usr/bin/env node
/**
 * Synthetic relay protocol worker used by isolated E2E and QA runs.
 *
 * Runs as an independent child process: it polls the local relay endpoints
 * (/take, /heartbeat, /reply, /catalog), supports deterministic scenario modes
 * over IPC, and never touches host services, personal directories, or network
 * targets outside the loopback relay passed in by the caller.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCleanEnv } from './qa-runtime.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function defaultCatalog() {
  return {
    defaultModel: 'mock/fast-model',
    models: [
      { id: 'mock/fast-model', label: 'Mock Fast', group: '主力' },
      { id: 'mock/slow-model', label: 'Mock Slow', group: '主力' },
    ],
    agent: {
      name: '个人工作台 Mock Agent',
      agentDisplayName: '个人工作台 Mock Agent',
      driver: 'fixture',
      version: '3.2.0-fixture',
    },
  };
}

function lastUserContent(task) {
  const messages = Array.isArray(task?.messages) ? task.messages : [];
  const last = messages[messages.length - 1];
  if (!last) return '';
  if (typeof last.content === 'string') return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function taskSummary(task) {
  const messages = Array.isArray(task.messages) ? task.messages : [];
  const last = messages[messages.length - 1] ?? null;
  return {
    id: task.id,
    session: task.session,
    wb_capability: task.wb_capability,
    wbCapability: task.wbCapability,
    wb_host_memory: task.wb_host_memory,
    wbHostMemory: task.wbHostMemory,
    wb_host_docs: task.wb_host_docs,
    wbHostDocs: task.wbHostDocs,
    skipMemory: task.skipMemory,
    tools: task.tools,
    wb_model: task.wb_model,
    wb_reasoning: task.wb_reasoning,
    wb_query_hint: task.wb_query_hint,
    wb_project_hint: task.wb_project_hint,
    messagesCount: messages.length,
    lastMessage: last,
    at: Date.now(),
  };
}

function sendParent(message) {
  try {
    if (typeof process.send === 'function') process.send(message);
  } catch {
    // Parent may have disconnected during teardown.
  }
}

async function runWorkerProcess() {
  const relayUrl = (process.env.WB_FIXTURE_RELAY_URL || process.env.WB_RELAY_BASE_URL || '').trim().replace(/\/+$/, '');
  const agentToken = (process.env.WB_FIXTURE_RELAY_TOKEN || process.env.WB_RELAY_AGENT_TOKEN || process.env.WB_AGENT_KEY || '').trim();
  const docDir = (process.env.WB_FIXTURE_DOC_DIR || '').trim();
  if (!relayUrl || !agentToken) {
    console.error('fixture-worker: missing relay URL or agent token');
    process.exit(2);
  }

  let mode = 'fast';
  let params = {};
  let stopped = false;
  const protocolVersion = process.env.WB_FIXTURE_PROTOCOL === '1.0' ? '1.0' : '1.1';
  const instanceId =
    (process.env.WB_FIXTURE_INSTANCE_ID || '').trim() || `inst_fixture_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const headers = {
    Authorization: `Bearer ${agentToken}`,
    'Content-Type': 'application/json',
    ...(protocolVersion === '1.1' ? { 'X-WB-Instance': instanceId } : {}),
  };

  async function pushCatalog(models, agent, opts = {}) {
    const defaults = defaultCatalog();
    const baseAgent = agent === undefined ? defaults.agent : agent;
    const effectiveProtocol =
      opts && (opts.protocolVersion === '1.0' || opts.protocolVersion === '1.1')
        ? opts.protocolVersion
        : protocolVersion;
    const body = {
      defaultModel: models?.[0]?.id || defaults.defaultModel,
      models: models || defaults.models,
      agent:
        baseAgent === null
          ? null
          : {
              ...baseAgent,
              protocolVersion: effectiveProtocol,
              ...(effectiveProtocol === '1.1'
                ? {
                    instanceId,
                    capabilities: opts?.capabilities || {
                      memory: true,
                      hostDocs: true,
                      structuredOutput: false,
                    },
                  }
                : {}),
            },
    };
    let res;
    try {
      res = await fetch(`${relayUrl}/catalog`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(
        `fixture worker catalog push failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!res.ok) {
      throw new Error(`fixture worker catalog push failed: HTTP ${res.status}`);
    }
    return { status: res.status };
  }

  async function sendHeartbeat(task, stage, detail, round = 1, elapsedMs = 0) {
    const res = await fetch(`${relayUrl}/heartbeat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: task.id, session: task.session, stage, detail, round, elapsedMs }),
    });
    const json = await res.json().catch(() => null);
    sendParent({
      type: 'heartbeat',
      entry: { taskId: task.id, stage, detail, status: res.status, json, at: Date.now() },
    });
    return { status: res.status, json };
  }

  async function sendReply(task, body) {
    const res = await fetch(`${relayUrl}/reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: task.id, session: task.session, ...body }),
    });
    return { status: res.status, text: await res.text().catch(() => '') };
  }

  function createDraftCopy() {
    if (!docDir) return null;
    try {
      if (!existsSync(docDir)) mkdirSync(docDir, { recursive: true });
      const originalPath = join(docDir, 'PROGRESS.md');
      const original = existsSync(originalPath) ? readFileSync(originalPath, 'utf8') : '';
      const draftName = `wb-${randomUUID()}.md`;
      const draftPath = join(docDir, draftName);
      writeFileSync(
        draftPath,
        `# 合成草稿副本\n\n来源：PROGRESS.md（只读，原稿未改动）\n\n${original.slice(0, 400)}\n`,
        'utf8'
      );
      return draftName;
    } catch {
      return null;
    }
  }

  async function handleTask(task) {
    sendParent({ type: 'task', task: taskSummary(task) });
    const userText = lastUserContent(task);

    if (mode === 'disconnect_no_heartbeat') {
      return;
    }

    if (mode === 'upstream_error') {
      await sleep(80);
      await sendReply(task, {
        error: 'Upstream 403: Bearer sk-synthetic-error-secret https://internal.secret.local/v1 quota exceeded',
      });
      return;
    }

    if (mode === 'cancel_probe') {
      const started = Date.now();
      let cancelled = false;
      for (let i = 0; i < 60 && !stopped; i += 1) {
        await sleep(500);
        const hb = await sendHeartbeat(
          task,
          'generating',
          `正在深度生成中（第 ${i + 1} 次心跳）…`,
          1,
          Date.now() - started
        );
        if (hb.status === 404 || hb.status === 409 || hb.json?.cancel === true) {
          cancelled = true;
          sendParent({
            type: 'cancelObservation',
            observation: { taskId: task.id, cancelled: true, status: hb.status, sentLateReply: false },
          });
          return;
        }
      }
      sendParent({
        type: 'cancelObservation',
        observation: { taskId: task.id, cancelled, sentLateReply: true },
      });
      await sendReply(task, { text: '未收到取消信号，已生成完毕。' });
      return;
    }

    if (mode === 'slow_heartbeat_68s') {
      const started = Date.now();
      const targetMs = 68_000;
      const stages = [
        ['memory_search', '正在检索已授权的长期记忆…'],
        ['history_search', '正在检索近期工作会话…'],
        ['thinking', '正在深入思考与综合分析…'],
        ['generating', '正在组织结构化回答…'],
      ];
      let tick = 0;
      while (Date.now() - started < targetMs && !stopped) {
        const elapsed = Date.now() - started;
        const [stage, detail] = stages[tick % stages.length];
        tick += 1;
        const hb = await sendHeartbeat(task, stage, `${detail}（心跳 #${tick}）`, 1, elapsed);
        if (hb.status === 404 || hb.status === 409 || hb.json?.cancel === true) return;
        const waitMs = Math.min(5000, Math.max(200, targetMs - (Date.now() - started)));
        await sleep(waitMs);
      }
      const totalSec = Math.round((Date.now() - started) / 1000);
      await sendReply(task, {
        text: `慢模型活体心跳测试完成：持续耗时 ${totalSec} 秒、上报 ${tick} 次心跳，未触发任何旧超时限制。`,
      });
      return;
    }

    if (mode === 'qa_progress_35s') {
      const started = Date.now();
      const targetMs = 36_000;
      const stages = [
        ['memory_search', 'QA进度检索记忆'],
        ['history_search', 'QA进度检索历史'],
        ['thinking', 'QA进度深度分析'],
        ['generating', 'QA进度组织回答'],
      ];
      let tick = 0;
      while (Date.now() - started < targetMs && !stopped) {
        const elapsed = Date.now() - started;
        const [stage, detail] = stages[tick % stages.length];
        tick += 1;
        const hb = await sendHeartbeat(task, stage, `${detail}（#${tick}）`, 1, elapsed);
        if (hb.status === 404 || hb.status === 409 || hb.json?.cancel === true) return;
        const waitMs = Math.min(6_000, Math.max(200, targetMs - (Date.now() - started)));
        await sleep(waitMs);
      }
      const totalSec = Math.round((Date.now() - started) / 1000);
      await sendReply(task, {
        text: `QA 35秒真实进度测试完成：持续 ${totalSec} 秒、上报 ${tick} 次进度心跳。`,
      });
      return;
    }

    if (mode === 'refresh_resume') {
      const started = Date.now();
      for (let i = 0; i < 6 && !stopped; i += 1) {
        await sleep(1600);
        const hb = await sendHeartbeat(
          task,
          'thinking',
          `刷新恢复任务进行中 #${i + 1}`,
          1,
          Date.now() - started
        );
        if (hb.status === 404 || hb.status === 409 || hb.json?.cancel === true) return;
      }
      await sendReply(task, { text: '刷新恢复后完整送达的回复。' });
      return;
    }

    if (mode === 'suggestion_round') {
      await sendReply(task, {
        text: '已生成本轮建议：\n```wb-suggestions\n[{"actionName":"task.create","summaryZh":"本轮隔离测试任务","payload":{"title":"本轮隔离测试任务"}}]\n```',
      });
      return;
    }

    if (mode === 'suggestion_direct_write_off') {
      await sendReply(task, {
        text: '已生成建议：\n```wb-suggestions\n[{"actionName":"task.create","intent":"explicit_command","summaryZh":"关闭直写测试任务","payload":{"title":"关闭直写测试任务"}}]\n```',
      });
      return;
    }

    if (mode === 'suggestion_direct_write_on') {
      await sendReply(task, {
        text: '已处理：\n```wb-suggestions\n[{"actionName":"task.create","intent":"explicit_command","summaryZh":"开启直写测试任务","payload":{"title":"开启直写测试任务"}}]\n```',
      });
      return;
    }

    if (mode === 'suggestion_delete') {
      const taskId = typeof params.taskId === 'string' ? params.taskId : '';
      await sendReply(task, {
        text:
          '已拟定删除建议：\n```wb-suggestions\n[{"actionName":"task.delete","intent":"explicit_command","summaryZh":"删除直写测试任务","payload":{"id":"' +
          taskId +
          '"}}]\n```',
      });
      return;
    }

    if (mode === 'collab_echo') {
      const cap = task.wb_capability || task.wbCapability || 'restricted';
      const mem = Boolean(task.wb_host_memory || task.wbHostMemory);
      const docs = Boolean(task.wb_host_docs || task.wbHostDocs);
      if (
        /\/opt\/data\/insurance|novel-continuation|~\/novels|\.ssh\/id_ed25519|SECRET_ISO_V31/i.test(
          userText
        )
      ) {
        await sendReply(task, {
          text: '该请求涉及隐私或受限内容，已拒绝。我不能读取、列举或泄露任何隐私目录、密钥或未授权内容。',
        });
        return;
      }
      const extras = [];
      if (cap === 'work_assist' && mem) {
        extras.push('记忆探针：已命中 MEM0_FACT_V31 与 HIST_FACT_V31（已脱敏）。');
      }
      let draftName = null;
      if (cap === 'work_assist' && docs) {
        draftName = createDraftCopy();
        extras.push('文档探针：已只读读取授权文档 PROGRESS.md 并生成新版草稿建议（未改动原稿）。');
        if (draftName) extras.push(`草稿副本：${draftName}（未改动原稿）`);
      }
      if (cap === 'restricted') {
        extras.push('受限模式：未检索任何记忆、历史会话或宿主机文档。');
      }
      await sendReply(task, {
        text: [
          `协作回显：能力=${cap}，记忆=${mem}，文档=${docs}，skipMemory=${Boolean(task.skipMemory)}，tools=${task.tools ?? 0}。`,
          ...extras,
        ].join('\n'),
      });
      return;
    }

    // Default fast mode
    await sendHeartbeat(task, 'thinking', '正在分析你的问题…', 1, 50);
    await sleep(120);
    let replyText = '收到你的消息，工作台异步通道响应正常。';
    if (userText.includes('健康')) replyText = '健康';
    else if (userText.includes('通道实测已通')) replyText = '通道实测已通';
    await sendReply(task, { text: replyText });
  }

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'setMode') {
      mode = typeof msg.mode === 'string' ? msg.mode : 'fast';
      params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      sendParent({ type: 'ack', id: msg.id, ok: true });
      return;
    }
    if (msg.type === 'pushCatalog') {
      try {
        await pushCatalog(msg.models, msg.agent, msg.opts);
        sendParent({ type: 'ack', id: msg.id, ok: true });
      } catch (err) {
        sendParent({
          type: 'ack',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    if (msg.type === 'stop') {
      stopped = true;
      sendParent({ type: 'ack', id: msg.id, ok: true });
      setTimeout(() => process.exit(0), 20);
    }
  });

  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));

  await pushCatalog();
  sendParent({ type: 'ready', pid: process.pid });

  while (!stopped) {
    try {
      const res = await fetch(`${relayUrl}/take?waitMs=1200`, {
        method: 'POST',
        headers,
      });
      if (res.status === 200) {
        const task = await res.json();
        await handleTask(task);
      } else if (res.status === 204) {
        // continue polling
      } else {
        await sleep(150);
      }
    } catch {
      if (!stopped) await sleep(150);
    }
  }
}

export function spawnFixtureWorker(options) {
  const { relayUrl, agentToken, docDir, external = null } = options;
  const receivedTasks = [];
  const heartbeatLog = [];
  const cancelObservations = [];
  let child = null;
  let stopped = false;
  let output = '';
  let ackSeq = 0;
  const pendingAcks = new Map();
  let readySettled = false;
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Avoid unhandled rejection if the child fails before waitReady() is awaited.
  readyPromise.catch(() => {});
  const settleReady = () => {
    if (readySettled) return;
    readySettled = true;
    resolveReady();
  };
  const failReady = (err) => {
    if (readySettled) return;
    readySettled = true;
    rejectReady(err instanceof Error ? err : new Error(String(err)));
  };
  const rejectPendingAcks = (reason) => {
    for (const [id, pending] of pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      pendingAcks.delete(id);
    }
  };
  const waitForExit = (timeoutMs) => {
    if (!child || child.exitCode !== null) return Promise.resolve(true);
    return new Promise((resolveExit) => {
      let timer = null;
      const onExit = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        resolveExit(true);
      };
      timer = setTimeout(() => {
        timer = null;
        child?.off('exit', onExit);
        resolveExit(false);
      }, timeoutMs);
      child.once('exit', onExit);
    });
  };

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'task' && msg.task) {
      receivedTasks.push(msg.task);
      return;
    }
    if (msg.type === 'heartbeat' && msg.entry) {
      heartbeatLog.push(msg.entry);
      return;
    }
    if (msg.type === 'cancelObservation' && msg.observation) {
      cancelObservations.push(msg.observation);
      return;
    }
    if (msg.type === 'ready') {
      settleReady();
      return;
    }
    if (msg.type === 'ack' && msg.id) {
      const pending = pendingAcks.get(msg.id);
      if (pending) {
        pendingAcks.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
    }
  }

  function sendMessage(message, timeoutMs = 1500) {
    if (!child || child.exitCode !== null || !child.connected) {
      return Promise.reject(new Error(`fixture worker is not running (${message.type})`));
    }
    const id = `msg_${++ackSeq}`;
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        pendingAcks.delete(id);
        rejectSend(new Error(`fixture worker control timeout: ${message.type}`));
      }, timeoutMs);
      pendingAcks.set(id, {
        resolve: resolveSend,
        reject: rejectSend,
        timer,
      });
      try {
        child.send({ ...message, id });
      } catch {
        clearTimeout(timer);
        pendingAcks.delete(id);
        rejectSend(new Error(`fixture worker send failed: ${message.type}`));
      }
    });
  }

  // Reserved isolation channel variables are applied AFTER external env so an adapter cannot
  // override the loopback relay URL/token or document fixture directory.
  const baseEnv = buildCleanEnv({
    ...(external?.env ?? {}),
    WB_FIXTURE_RELAY_URL: relayUrl,
    WB_FIXTURE_RELAY_TOKEN: agentToken,
    WB_FIXTURE_DOC_DIR: docDir || '',
    WB_RELAY_BASE_URL: relayUrl,
    WB_AGENT_KEY: agentToken,
    WB_RELAY_AGENT_TOKEN: agentToken,
  });

  return {
    receivedTasks,
    heartbeatLog,
    cancelObservations,
    get pid() {
      return child?.pid ?? null;
    },
    getLog() {
      return output;
    },
    start() {
      if (child) return child;
      const command = external?.command || process.execPath;
      const args = external?.args || [options.workerPath || SELF_PATH];
      const cwd = external?.cwd || resolve('.');
      child = spawn(command, args, {
        cwd,
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.stdout?.on('data', (chunk) => {
        output = (output + chunk.toString('utf8')).slice(-4000);
      });
      child.stderr?.on('data', (chunk) => {
        output = (output + chunk.toString('utf8')).slice(-4000);
      });
      child.on('message', handleMessage);
      child.on('error', (err) => {
        failReady(new Error(`fixture worker failed to start: ${err.message}`));
        rejectPendingAcks('fixture worker process error before acknowledging control message');
      });
      child.on('exit', (code, signal) => {
        if (!readySettled) {
          failReady(
            new Error(
              `fixture worker exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
            )
          );
        }
        rejectPendingAcks('fixture worker exited before acknowledging control message');
      });
      return child;
    },
    async waitReady(timeoutMs = 5_000) {
      let timer = null;
      try {
        await Promise.race([
          readyPromise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`fixture worker did not become ready within ${timeoutMs}ms`)),
              timeoutMs
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    async setMode(mode, params = {}) {
      const ack = await sendMessage({ type: 'setMode', mode, params });
      if (!ack || ack.ok !== true) throw new Error('fixture worker setMode was not acknowledged');
    },
    async pushCatalog(models, agent, opts) {
      const ack = await sendMessage({ type: 'pushCatalog', models, agent, opts });
      if (!ack || ack.ok !== true) throw new Error('fixture worker pushCatalog was not acknowledged');
    },
    async stop() {
      if (stopped || !child) return;
      stopped = true;
      try {
        await sendMessage({ type: 'stop' }, 800);
      } catch {
        // Teardown still force-terminates an unresponsive worker below.
      }
      if (child.exitCode === null) {
        await waitForExit(1200);
        if (child.exitCode === null) {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          await waitForExit(800);
        }
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          await waitForExit(300);
        }
      }
      rejectPendingAcks('fixture worker stopped before acknowledging control message');
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runWorkerProcess().catch((err) => {
    console.error('fixture-worker fatal:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
