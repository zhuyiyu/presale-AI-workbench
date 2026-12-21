#!/usr/bin/env node
/**
 * Minimal Relay Protocol v1 bridge example (Node 22+, zero dependencies).
 * Connects any personal Agent HTTP endpoint to Presale AI Workbench's right-side chat panel.
 *
 * Usage:
 *   WB_RELAY_BASE_URL=http://127.0.0.1:8081 \
 *   WB_AGENT_KEY=<relay-agent-key> \
 *   AGENT_ENDPOINT=http://127.0.0.1:9000/chat \
 *   node channels/agent-bridge-example/bridge.mjs
 */

const RELAY_URL = (process.env.WB_RELAY_BASE_URL || 'http://127.0.0.1:8081').replace(/\/+$/, '');
const AGENT_KEY = (process.env.WB_AGENT_KEY || '').trim();
const AGENT_ENDPOINT = (process.env.AGENT_ENDPOINT || '').trim();

if (!AGENT_KEY || !AGENT_ENDPOINT) {
  console.error('Set WB_AGENT_KEY and AGENT_ENDPOINT before running bridge.mjs');
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${AGENT_KEY}`,
  'Content-Type': 'application/json',
};

async function forwardToPersonalAgent(job) {
  const res = await fetch(AGENT_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: job.session,
      messages: job.messages,
      model: job.wb_model || undefined,
      reasoning: job.wb_reasoning || undefined,
    }),
  });
  if (!res.ok) throw new Error(`Agent endpoint returned HTTP ${res.status}`);
  const data = await res.json();
  return String(data.reply || data.content || data.text || '').trim() || '（无回复）';
}

async function pollLoop() {
  console.log(`[bridge] polling ${RELAY_URL}/take -> ${AGENT_ENDPOINT}`);
  while (true) {
    try {
      const res = await fetch(`${RELAY_URL}/take`, { method: 'POST', headers, body: '{}' });
      if (res.status === 204) continue;
      if (!res.ok) {
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }
      const job = await res.json();
      const content = await forwardToPersonalAgent(job);
      const reply = await fetch(`${RELAY_URL}/reply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: job.id, session: job.session, text: content }),
      });
      if(!reply.ok) throw Error(`Reply HTTP ${reply.status}`);
    } catch (err) {
      console.error('[bridge] error:', err.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

pollLoop();
