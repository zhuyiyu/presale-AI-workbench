import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiApp } from '../src/app.js';
import { createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import { normalizeVoiceBaseUrl, sanitizeVoiceError } from '../src/routes/voice.js';

async function startMockSttServer(options: {
  expectedKey: string;
  models404?: boolean;
  transcriptText?: string;
}): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${options.expectedKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      if (options.models404) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'whisper-1' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: options.transcriptText ?? '明天下午三点跟张工过方案' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1` };
}

test('V3.1 W2 BYOK STT: unconfigured 403 gate, partial config stays disabled, zero key echo, transcribe, hotword & clearSecret', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v31-w2-'));
  const secretKey = 'sk-super-secret-stt-key-987654321';
  const mockStt = await startMockSttServer({
    expectedKey: secretKey,
    transcriptText: '明天下午三点跟张工过华东中抬方案',
  });

  try {
    const db = openDatabase(join(dir, 'v3.sqlite'), { initSchema: true });
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });

    // Create a mock RelayBridge for testing hotword correction & timeout fallback
    const relayPrompts: string[] = [];
    let relayMode: 'correct' | 'timeout' | 'offline' = 'correct';
    const fakeRelay = new RelayBridge();
    fakeRelay.isOnline = () => relayMode !== 'offline';
    fakeRelay.ask = async (req) => {
      relayPrompts.push(req.messages.map((m) => m.content).join('\n'));
      if (relayMode === 'timeout') {
        throw new Error('simulated_timeout');
      }
      return '明天下午三点跟张工过华东中台方案。';
    };

    const { app, actionEngine } = createApiApp({
      db,
      relayBridge: fakeRelay,
      outboundPolicy: {
        allowLoopbackHttp: true,
        allowedHosts: ['stt.example.com', '127.0.0.1'],
      },
    });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'voice-test',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const authHeader = { Authorization: `Bearer ${tok.plainToken}` };

    // Create normal + isolated projects to verify hotword never leaks isolated names
    const actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active' as const,
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session' as const,
      allowDirectWrite: true,
    };
    actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '华东中台', client: '华东能源' },
    });
    actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '绝密隐私项目XYZ', aiScopePolicy: 'isolated' },
    });

    // 0. Check CSP includes media-src 'self' blob: and Tauri CORS allows PUT/DELETE
    const healthRes = await app.fetch(new Request('http://127.0.0.1/health'));
    const csp = healthRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("media-src 'self' blob:"), `CSP must include media-src blob:, got: ${csp}`);
    assert.ok(csp.includes("style-src 'self'"), 'CSP must preserve strict style-src self');

    const corsRes = await app.fetch(
      new Request('http://127.0.0.1/api/voice/settings', {
        method: 'OPTIONS',
        headers: { Origin: 'https://tauri.localhost' },
      })
    );
    assert.equal(corsRes.status, 204);
    const methods = corsRes.headers.get('access-control-allow-methods') || '';
    assert.ok(methods.includes('PUT') && methods.includes('DELETE'));

    // 1. Unconfigured status & transcribe hard 403
    const status0 = await (await app.fetch(new Request('http://127.0.0.1/api/voice/status', { headers: authHeader }))).json() as { voice: Record<string, unknown> };
    assert.equal(status0.voice.configured, false);
    assert.equal(status0.voice.enabled, false);
    assert.equal(status0.voice.baseUrl, '');

    const fd0 = new FormData();
    fd0.append('file', new Blob([new Uint8Array(64)], { type: 'audio/webm' }), 'a.webm');
    const tr0 = await app.fetch(
      new Request('http://127.0.0.1/api/ai/transcribe', {
        method: 'POST',
        headers: authHeader,
        body: fd0,
      })
    );
    assert.equal(tr0.status, 403);
    const tr0Json = (await tr0.json()) as { code: string };
    assert.equal(tr0Json.code, 'stt_not_configured');

    // 2. Partial config (baseUrl only, no apiKey) stays disabled even when enabled: true is requested
    const putPartial = await app.fetch(
      new Request('http://127.0.0.1/api/voice/settings', {
        method: 'PUT',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: mockStt.baseUrl, enabled: true }),
      })
    );
    assert.equal(putPartial.status, 200);
    const partialJson = (await putPartial.json()) as { voice: Record<string, unknown> };
    assert.equal(partialJson.voice.configured, false);
    assert.equal(partialJson.voice.enabled, false);

    // 3. Full BYOK config -> test connection passes, 0 plaintext key echo across all endpoints
    const putFull = await app.fetch(
      new Request('http://127.0.0.1/api/voice/settings', {
        method: 'PUT',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: mockStt.baseUrl,
          apiKey: secretKey,
          model: 'whisper-1',
          language: 'zh-CN',
          enabled: true,
          hotwordCorrection: false,
        }),
      })
    );
    assert.equal(putFull.status, 200);
    const fullText = await putFull.text();
    assert.ok(!fullText.includes(secretKey), 'PUT response must never echo plaintext apiKey');
    const fullJson = JSON.parse(fullText) as { voice: { configured: boolean; enabled: boolean; apiKeyMask: string } };
    assert.equal(fullJson.voice.configured, true);
    assert.equal(fullJson.voice.enabled, true);
    assert.ok(fullJson.voice.apiKeyMask.includes('••••'));

    for (const ep of ['/api/voice/status', '/api/bootstrap', '/api/settings', '/api/agent/settings', '/api/agent/export']) {
      const txt = await (await app.fetch(new Request(`http://127.0.0.1${ep}`, { headers: authHeader }))).text();
      assert.ok(!txt.includes(secretKey), `Endpoint ${ep} leaked plaintext STT apiKey!`);
    }

    const testRes = await (
      await app.fetch(
        new Request('http://127.0.0.1/api/voice/test', {
          method: 'POST',
          headers: { ...authHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      )
    ).json() as { ok: boolean; stage: string };
    assert.equal(testRes.ok, true);
    assert.equal(testRes.stage, 'models');

    // 4. Invalid MIME -> 400; > 10MB -> 413
    const fdBadMime = new FormData();
    fdBadMime.append('file', new Blob(['not-audio'], { type: 'text/plain' }), 'a.txt');
    const badMimeRes = await app.fetch(
      new Request('http://127.0.0.1/api/ai/transcribe', {
        method: 'POST',
        headers: authHeader,
        body: fdBadMime,
      })
    );
    assert.equal(badMimeRes.status, 400);

    // Empty MIME non-audio file must still be rejected by extension allowlist
    const fdEmptyMime = new FormData();
    fdEmptyMime.append('file', new Blob(['not-audio'], { type: '' }), 'notes.txt');
    const emptyMimeRes = await app.fetch(
      new Request('http://127.0.0.1/api/ai/transcribe', {
        method: 'POST',
        headers: authHeader,
        body: fdEmptyMime,
      })
    );
    assert.equal(emptyMimeRes.status, 400);
    const emptyMimeJson = (await emptyMimeRes.json()) as { code: string };
    assert.equal(emptyMimeJson.code, 'invalid_audio_mime');

    const fdTooBig = new FormData();
    fdTooBig.append('file', new Blob([new Uint8Array(10 * 1024 * 1024 + 16)], { type: 'audio/webm' }), 'big.webm');
    const bigRes = await app.fetch(
      new Request('http://127.0.0.1/api/ai/transcribe', {
        method: 'POST',
        headers: authHeader,
        body: fdTooBig,
      })
    );
    assert.equal(bigRes.status, 413);

    // 5. Normal pure transcription (hotwordCorrection = false)
    const fdOk = new FormData();
    fdOk.append('file', new Blob([new Uint8Array(128)], { type: 'audio/webm' }), 'rec.webm');
    fdOk.append('mode', 'dictation');
    const trOk = await (
      await app.fetch(
        new Request('http://127.0.0.1/api/ai/transcribe', {
          method: 'POST',
          headers: authHeader,
          body: fdOk,
        })
      )
    ).json() as { ok: boolean; text: string; rawText: string; corrected: boolean };
    assert.equal(trOk.ok, true);
    assert.equal(trOk.text, '明天下午三点跟张工过华东中抬方案');
    assert.equal(trOk.corrected, false);

    // 6. Enable hotwordCorrection -> dictation corrects without leaking isolated project, agent_chat skips, failure degrades
    await app.fetch(
      new Request('http://127.0.0.1/api/voice/settings', {
        method: 'PUT',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hotwordCorrection: true }),
      })
    );

    const fdCorr = new FormData();
    fdCorr.append('file', new Blob([new Uint8Array(128)], { type: 'audio/webm' }), 'rec.webm');
    fdCorr.append('mode', 'dictation');
    const trCorr = await (
      await app.fetch(
        new Request('http://127.0.0.1/api/ai/transcribe', {
          method: 'POST',
          headers: authHeader,
          body: fdCorr,
        })
      )
    ).json() as { ok: boolean; text: string; rawText: string; corrected: boolean };
    assert.equal(trCorr.ok, true);
    assert.equal(trCorr.corrected, true);
    assert.equal(trCorr.text, '明天下午三点跟张工过华东中台方案。');
    assert.ok(relayPrompts[0]?.includes('华东中台'));
    assert.ok(!relayPrompts[0]?.includes('绝密隐私项目XYZ'), 'Isolated project must never be sent to hotword prompt');

    // agent_chat skips hotword correction
    const fdAgent = new FormData();
    fdAgent.append('file', new Blob([new Uint8Array(128)], { type: 'audio/webm' }), 'rec.webm');
    fdAgent.append('mode', 'agent_chat');
    const trAgent = await (
      await app.fetch(
        new Request('http://127.0.0.1/api/ai/transcribe', {
          method: 'POST',
          headers: authHeader,
          body: fdAgent,
        })
      )
    ).json() as { ok: boolean; text: string; corrected: boolean };
    assert.equal(trAgent.corrected, false);
    assert.equal(trAgent.text, '明天下午三点跟张工过华东中抬方案');

    // Relay error/timeout degrades cleanly to rawText
    relayMode = 'timeout';
    const fdDegrade = new FormData();
    fdDegrade.append('file', new Blob([new Uint8Array(128)], { type: 'audio/webm' }), 'rec.webm');
    fdDegrade.append('mode', 'dictation');
    const trDeg = await (
      await app.fetch(
        new Request('http://127.0.0.1/api/ai/transcribe', {
          method: 'POST',
          headers: authHeader,
          body: fdDegrade,
        })
      )
    ).json() as { ok: boolean; text: string; corrected: boolean };
    assert.equal(trDeg.ok, true);
    assert.equal(trDeg.corrected, false);
    assert.equal(trDeg.text, '明天下午三点跟张工过华东中抬方案');

    // 7. clearSecret wipes key, disables voice, and re-enables 403 block
    const cleared = await (
      await app.fetch(
        new Request('http://127.0.0.1/api/voice/settings', {
          method: 'PUT',
          headers: { ...authHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ clearSecret: true }),
        })
      )
    ).json() as { voice: { configured: boolean; enabled: boolean; hasApiKey: boolean } };
    assert.equal(cleared.voice.configured, false);
    assert.equal(cleared.voice.enabled, false);
    assert.equal(cleared.voice.hasApiKey, false);

    const fdAfter = new FormData();
    fdAfter.append('file', new Blob([new Uint8Array(64)], { type: 'audio/webm' }), 'a.webm');
    const trAfter = await app.fetch(
      new Request('http://127.0.0.1/api/ai/transcribe', {
        method: 'POST',
        headers: authHeader,
        body: fdAfter,
      })
    );
    assert.equal(trAfter.status, 403);

    db.close();
  } finally {
    mockStt.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V3.1 W2 audit: voice_stt settings action masks/validates, voice routes reject scoped tokens, SSE refresh, URL/key sanitization', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v31-w2-audit-'));
  const secretKey = 'sk-voiceaction-secret-123456';
  try {
    const db = openDatabase(join(dir, 'v3.sqlite'), { initSchema: true });
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, sseHub } = createApiApp({
      db,
      outboundPolicy: {
        allowLoopbackHttp: true,
        allowedHosts: ['stt.example.com', '127.0.0.1'],
      },
    });
    const fullTok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'voice-audit-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const authHeader = { Authorization: `Bearer ${fullTok.plainToken}` };

    // normalizeVoiceBaseUrl rejects embedded credentials and non-http schemes
    assert.equal(normalizeVoiceBaseUrl('https://user:pass@stt.example.com/v1'), '');
    assert.equal(normalizeVoiceBaseUrl('https://user@stt.example.com/v1'), '');
    assert.equal(normalizeVoiceBaseUrl('ftp://stt.example.com/v1'), '');
    assert.equal(
      normalizeVoiceBaseUrl('https://stt.example.com/v1/'),
      'https://stt.example.com/v1'
    );

    // sanitizeVoiceError strips URLs and secrets
    const redacted = sanitizeVoiceError(
      `failed https://user:pass@stt.example.com/v1 with ${secretKey}`,
      [secretKey]
    );
    assert.ok(!redacted.includes('stt.example.com'));
    assert.ok(!redacted.includes(secretKey));
    const redactedUrlOnly = sanitizeVoiceError(
      'fetch https://upstream.example.com/audio/transcriptions failed',
      []
    );
    assert.ok(!redactedUrlOnly.includes('upstream.example.com'));

    // Action rejects invalid credential-bearing baseUrl with 400 validation_error
    const badActionRes = await app.fetch(
      new Request('http://127.0.0.1/api/actions/user.settings.update', {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          via: 'web',
          payload: {
            key: 'voice_stt',
            value: {
              baseUrl: 'https://user:pass@stt.example.com/v1',
              apiKey: secretKey,
            },
          },
        }),
      })
    );
    assert.equal(badActionRes.status, 400);
    const badActionJson = (await badActionRes.json()) as { code: string };
    assert.equal(badActionJson.code, 'validation_error');

    // Action validates/saves voice_stt and masks apiKey in response
    const actionRes = await app.fetch(
      new Request('http://127.0.0.1/api/actions/user.settings.update', {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          via: 'web',
          payload: {
            key: 'voice_stt',
            value: {
              baseUrl: 'https://stt.example.com/v1',
              apiKey: secretKey,
              enabled: true,
              model: 'whisper-1',
              language: 'zh-CN',
            },
          },
        }),
      })
    );
    assert.equal(actionRes.status, 200);
    const actionText = await actionRes.text();
    assert.ok(!actionText.includes(secretKey), 'voice_stt action must never echo plaintext apiKey');
    const actionJson = JSON.parse(actionText) as {
      ok: boolean;
      data: { key: string; value: Record<string, unknown> };
    };
    assert.equal(actionJson.ok, true);
    assert.equal(actionJson.data.key, 'voice_stt');
    assert.equal(actionJson.data.value.configured, true);
    assert.equal(actionJson.data.value.hasApiKey, true);
    assert.ok(String(actionJson.data.value.apiKeyMask).includes('••••'));
    assert.equal(Object.prototype.hasOwnProperty.call(actionJson.data.value, 'apiKey'), false);
    const storedRow = db
      .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'voice_stt'")
      .get(boot.user.id) as { value_json: string };
    assert.ok(storedRow.value_json.includes(secretKey));

    // agent:read and widget:rw tokens are rejected with 403 on both voice mutation routes
    const agentReadTok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'voice-agent-read',
      scopes: ['agent:read'],
      allowDirectWrite: false,
    });
    const widgetRwTok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'voice-widget-rw',
      scopes: ['widget:rw'],
      allowDirectWrite: true,
    });
    for (const tok of [agentReadTok, widgetRwTok]) {
      const scopedHeaders = {
        Authorization: `Bearer ${tok.plainToken}`,
        'Content-Type': 'application/json',
      };
      const putRes = await app.fetch(
        new Request('http://127.0.0.1/api/voice/settings', {
          method: 'PUT',
          headers: scopedHeaders,
          body: JSON.stringify({ enabled: false }),
        })
      );
      assert.equal(putRes.status, 403);
      const putJson = (await putRes.json()) as { code: string };
      assert.equal(putJson.code, 'forbidden');
      const testRes = await app.fetch(
        new Request('http://127.0.0.1/api/voice/test', {
          method: 'POST',
          headers: scopedHeaders,
          body: JSON.stringify({}),
        })
      );
      assert.equal(testRes.status, 403);
      const testJson = (await testRes.json()) as { code: string };
      assert.equal(testJson.code, 'forbidden');
    }

    // PUT /api/voice/settings broadcasts a settings mutation SSE event for immediate widget refresh
    const events: Array<Record<string, unknown>> = [];
    const unsubscribe = sseHub.subscribe(boot.user.id, (ev: Record<string, unknown>) =>
      events.push(ev)
    );
    const putOk = await app.fetch(
      new Request('http://127.0.0.1/api/voice/settings', {
        method: 'PUT',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
    );
    unsubscribe();
    assert.equal(putOk.status, 200);
    const settingEvent = events.find((e) => e.entityType === 'settings');
    assert.ok(settingEvent, 'PUT /api/voice/settings should broadcast a settings mutation event');
    assert.equal(settingEvent?.type, 'mutation');
    assert.equal(settingEvent?.settingKey, 'voice_stt');
    assert.equal(typeof settingEvent?.updatedAt, 'string');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
