import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, loadKeysFromDir, configureFromEnv, isRelayOnline } from './relay.mjs';

const AGENT = 'a'.repeat(32);
const APP = 'b'.repeat(32);
const SESSION = '0123456789abcdef'.repeat(4);
const WRONG_SESSION = 'fedcba9876543210'.repeat(4);
const AGENT_AUTH = { authorization: `Bearer ${AGENT}` };
const APP_AUTH = { authorization: `Bearer ${APP}` };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function postJson(url, body, headers = {}, signal) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
}

function chatBody(messages = [{ role: 'user', content: 'hello' }], extra = {}) {
  return { model: 'hermes-agent', stream: false, messages, ...extra };
}

function chatRequest(relay, body, headers = {}, signal) {
  return postJson(
    `${relay.loopbackUrl}/v1/chat/completions`,
    body,
    { ...APP_AUTH, 'x-hermes-session-key': SESSION, ...headers },
    signal,
  );
}

async function expectStatus(responsePromise, status) {
  const response = await responsePromise;
  assert.equal(response.status, status);
  await response.arrayBuffer();
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_SAMPLES = [
  ['png', PNG_HEADER],
  ['jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
  ['webp', Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'latin1'),
  ])],
  ['gif', Buffer.from('GIF89a', 'latin1')],
];

function imagePart(mime = 'png', bytes = PNG_HEADER) {
  return {
    type: 'image_url',
    image_url: { url: `data:image/${mime};base64,${bytes.toString('base64')}` },
  };
}

function pngDataUrlOfPayloadLength(payloadLength) {
  const byteLength = (Math.floor(payloadLength / 4) * 3);
  const data = Buffer.alloc(byteLength);
  PNG_HEADER.copy(data);
  const encoded = data.toString('base64');
  return `data:image/png;base64,${encoded}`;
}

function multimodalMessage(parts) {
  return { role: 'user', content: parts };
}

test('loads trimmed distinct keys and configures environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-relay-keys-'));
  try {
    writeFileSync(join(dir, 'agent'), ` ${AGENT}\n`);
    writeFileSync(join(dir, 'app'), `${APP}  \n`);
    const keys = loadKeysFromDir(dir);
    assert.equal(keys.agent, AGENT);
    assert.equal(keys.app, APP);

    const env = { WB_RELAY_DIR: dir, HERMES_TOKEN: 'old', HERMES_URL: 'old' };
    const configured = configureFromEnv(env);
    assert.equal(configured.agent, AGENT);
    assert.equal(configured.app, APP);
    assert.equal(env.HERMES_TOKEN, APP);
    assert.equal(env.HERMES_URL, 'http://127.0.0.1:18090');

    writeFileSync(join(dir, 'agent'), 'a'.repeat(31));
    assert.throws(() => loadKeysFromDir(dir));

    writeFileSync(join(dir, 'agent'), APP);
    assert.throws(() => loadKeysFromDir(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normal roundtrip sanitizes messages, rejects wrong session, delivers once', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    requestTimeoutMs: 5000,
    takeTimeoutMs: 150,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const chatPromise = chatRequest(
    relay,
    chatBody([{ role: 'user', content: 'hello', name: 'strip-me', extra: true }]),
  ).then(async (r) => ({ status: r.status, body: await r.json() }));

  const takeRes = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(takeRes.status, 200);
  const taken = await takeRes.json();
  assert.equal(taken.session, SESSION);
  assert.equal(typeof taken.id, 'string');
  assert.ok(taken.id.length > 0);
  assert.deepEqual(taken.messages, [{ role: 'user', content: 'hello' }]);

  const secondStart = Date.now();
  const secondTake = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(secondTake.status, 204);
  await secondTake.arrayBuffer();
  assert.ok(Date.now() - secondStart >= 80);

  await expectStatus(
    postJson(
      `${relay.publicUrl}/reply`,
      { id: taken.id, session: WRONG_SESSION, text: 'wrong' },
      AGENT_AUTH,
    ),
    409,
  );

  const replyRes = await postJson(
    `${relay.publicUrl}/reply`,
    { id: taken.id, session: SESSION, text: 'final answer' },
    AGENT_AUTH,
  );
  assert.equal(replyRes.status, 200);
  await replyRes.arrayBuffer();

  const chat = await chatPromise;
  assert.equal(chat.status, 200);
  assert.equal(chat.body.object, 'chat.completion');
  assert.equal(chat.body.model, 'hermes-agent');
  assert.equal(chat.body.choices[0].index, 0);
  assert.equal(chat.body.choices[0].message.role, 'assistant');
  assert.equal(chat.body.choices[0].message.content, 'final answer');
  assert.equal(chat.body.choices[0].finish_reason, 'stop');

  await expectStatus(
    postJson(
      `${relay.publicUrl}/reply`,
      { id: taken.id, session: SESSION, text: 'again' },
      AGENT_AUTH,
    ),
    404,
  );
});

test('rejects bad keys, invalid session, tools, and oversized bodies', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    takeTimeoutMs: 60,
    maxBodyBytes: 512,
    maxMessages: 2,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const valid = chatBody();
  await expectStatus(
    postJson(`${relay.loopbackUrl}/v1/chat/completions`, valid, {
      'x-hermes-session-key': SESSION,
    }),
    401,
  );
  await expectStatus(
    postJson(`${relay.loopbackUrl}/v1/chat/completions`, valid, {
      authorization: `Bearer ${APP.slice(0, -1)}c`,
      'x-hermes-session-key': SESSION,
    }),
    401,
  );
  await expectStatus(
    postJson(`${relay.loopbackUrl}/v1/chat/completions`, valid, {
      ...AGENT_AUTH,
      'x-hermes-session-key': SESSION,
    }),
    401,
  );
  await expectStatus(
    postJson(`${relay.loopbackUrl}/v1/chat/completions`, valid, {
      ...APP_AUTH,
      'x-hermes-session-key': SESSION.toUpperCase(),
    }),
    400,
  );
  await expectStatus(
    postJson(`${relay.loopbackUrl}/v1/chat/completions`, valid, {
      ...APP_AUTH,
      'x-hermes-session-key': 'a'.repeat(63),
    }),
    400,
  );

  await expectStatus(postJson(`${relay.publicUrl}/take`, {}), 401);
  await expectStatus(postJson(`${relay.publicUrl}/take`, {}, APP_AUTH), 401);
  await expectStatus(
    postJson(`${relay.publicUrl}/reply`, { id: 'x', session: SESSION, text: 'x' }),
    401,
  );
  await expectStatus(
    postJson(`${relay.publicUrl}/reply`, { id: 'x', session: SESSION, text: 'x' }, {
      authorization: `Bearer ${AGENT.slice(0, -1)}c`,
    }),
    401,
  );

  await expectStatus(chatRequest(relay, chatBody(undefined, { tools: [] })), 400);
  await expectStatus(chatRequest(relay, chatBody(undefined, { tool_choice: 'auto' })), 400);
  await expectStatus(chatRequest(relay, chatBody(undefined, { stream: true })), 400);
  await expectStatus(chatRequest(relay, chatBody(undefined, { model: 'other' })), 400);
  await expectStatus(
    chatRequest(relay, chatBody([{ role: 'tool', content: 'x' }])),
    400,
  );
  await expectStatus(
    chatRequest(relay, chatBody([{ role: 'assistant', content: 'x', tool_calls: [] }])),
    400,
  );
  await expectStatus(
    chatRequest(relay, chatBody([
      { role: 'user', content: '1' },
      { role: 'user', content: '2' },
      { role: 'user', content: '3' },
    ])),
    400,
  );
  await expectStatus(
    chatRequest(relay, chatBody([{ role: 'user', content: 'x'.repeat(1024) }])),
    413,
  );
  await expectStatus(postJson(`${relay.publicUrl}/take`, { extra: 1 }, AGENT_AUTH), 400);

  await expectStatus(
    fetch(`${relay.publicUrl}/take`, { method: 'GET', headers: AGENT_AUTH }),
    405,
  );
  await expectStatus(fetch(`${relay.publicUrl}/unknown`, { method: 'POST' }), 404);
  await expectStatus(
    fetch(`${relay.loopbackUrl}/v1/chat/completions`, { method: 'GET' }),
    405,
  );

  const take = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(take.status, 204);
  await take.arrayBuffer();
});

test('times out pending and delivered tasks', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    requestTimeoutMs: 180,
    takeTimeoutMs: 80,
    bodyTimeoutMs: 1000,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const firstStart = Date.now();
  await expectStatus(chatRequest(relay, chatBody()), 504);
  assert.ok(Date.now() - firstStart >= 100);

  const noTask = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(noTask.status, 204);
  await noTask.arrayBuffer();

  const chatPromise = chatRequest(relay, chatBody()).then(async (r) => ({
    status: r.status,
    body: await r.json(),
  }));
  const takeRes = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(takeRes.status, 200);
  const taken = await takeRes.json();
  assert.equal(taken.session, SESSION);

  const chat = await chatPromise;
  assert.equal(chat.status, 504);
  assert.equal(chat.body.error.type, 'timeout_error');

  await expectStatus(
    postJson(
      `${relay.publicUrl}/reply`,
      { id: taken.id, session: SESSION, text: 'too late' },
      AGENT_AUTH,
    ),
    404,
  );
});

test('cleans up delivered task when loopback disconnects', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    requestTimeoutMs: 5000,
    takeTimeoutMs: 120,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const controller = new AbortController();
  const chatPromise = chatRequest(relay, chatBody(), {}, controller.signal).catch((err) => err);

  const takeRes = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(takeRes.status, 200);
  const taken = await takeRes.json();

  controller.abort();
  await chatPromise;

  let status = 0;
  for (let i = 0; i < 25; i += 1) {
    const probe = await postJson(
      `${relay.publicUrl}/reply`,
      { id: taken.id, session: WRONG_SESSION, text: 'probe' },
      AGENT_AUTH,
    );
    status = probe.status;
    await probe.arrayBuffer();
    if (status === 404) break;
    await sleep(20);
  }
  assert.equal(status, 404);

  const takeAgain = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(takeAgain.status, 204);
  await takeAgain.arrayBuffer();
});

test('limits concurrent take waiters', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    takeTimeoutMs: 150,
    maxWaiters: 1,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const firstPromise = postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  await sleep(30);
  await expectStatus(postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH), 503);
  const first = await firstPromise;
  assert.equal(first.status, 204);
  await first.arrayBuffer();
});

test('accepts last user multimodal content with inline PNG/JPEG/WebP/GIF images', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    requestTimeoutMs: 5000,
    takeTimeoutMs: 150,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const parts = [
    { type: 'text', text: '看看这些图' },
    ...IMAGE_SAMPLES.map(([mime, bytes]) => imagePart(mime, bytes)),
  ];
  const chatPromise = chatRequest(
    relay,
    chatBody([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'reply' },
      multimodalMessage(parts),
    ]),
  ).then(async (r) => ({ status: r.status, body: await r.json() }));

  const takeRes = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(takeRes.status, 200);
  const taken = await takeRes.json();
  assert.equal(taken.session, SESSION);
  assert.equal(taken.messages.length, 4);
  assert.deepEqual(taken.messages[3], {
    role: 'user',
    content: [
      { type: 'text', text: '看看这些图' },
      ...parts.slice(1),
    ],
  });
  assert.deepEqual(
    taken.messages[3].content.slice(1),
    parts.slice(1).map((p) => ({
      type: 'image_url',
      image_url: { url: p.image_url.url },
    })),
  );

  const replyRes = await postJson(
    `${relay.publicUrl}/reply`,
    { id: taken.id, session: SESSION, text: '看到了' },
    AGENT_AUTH,
  );
  assert.equal(replyRes.status, 200);
  await replyRes.arrayBuffer();
  const chat = await chatPromise;
  assert.equal(chat.status, 200);
  assert.equal(chat.body.choices[0].message.content, '看到了');
});

test('rejects malformed or oversized multimodal content', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    requestTimeoutMs: 5000,
    takeTimeoutMs: 60,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const validPart = imagePart();
  const tooManyImages = [
    { type: 'text', text: 'many' },
    ...Array.from({ length: 5 }, () => validPart),
  ];
  const oversizedSingle = [
    { type: 'text', text: 'big' },
    {
      type: 'image_url',
      image_url: { url: pngDataUrlOfPayloadLength(1_500_000) },
    },
  ];
  const oversizedTotal = [
    { type: 'text', text: 'total' },
    ...Array.from({ length: 4 }, () => ({
      type: 'image_url',
      image_url: { url: pngDataUrlOfPayloadLength(900_000) },
    })),
  ];

  const badBodies = [
    chatBody([multimodalMessage([{ type: 'text', text: 'no images' }])]),
    chatBody([multimodalMessage([validPart])]),
    chatBody([
      multimodalMessage([
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
        validPart,
      ]),
    ]),
    chatBody([multimodalMessage([{ type: 'text', text: 'x' }, {
      type: 'image_url',
      image_url: { url: 'https://example.com/a.png' },
    }])]),
    chatBody([multimodalMessage([{ type: 'text', text: 'x' }, {
      type: 'image_url',
      image_url: { url: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` },
    }])]),
    chatBody([multimodalMessage([{ type: 'text', text: 'x' }, {
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,@@@' },
    }])]),
    chatBody([multimodalMessage([{ type: 'text', text: 'x' }, {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${Buffer.from('GIF89a').toString('base64')}` },
    }])]),
    chatBody([multimodalMessage([
      { type: 'text', text: 'x' },
      validPart,
      { type: 'input_audio', input_audio: {} },
    ])]),
    chatBody([multimodalMessage([
      { type: 'text', text: 'x' },
      { type: 'image_url', image_url: { url: validPart.image_url.url, detail: 'high' } },
    ])]),
    chatBody([multimodalMessage(tooManyImages)]),
    chatBody([multimodalMessage(oversizedSingle)]),
    chatBody([multimodalMessage(oversizedTotal)]),
    chatBody([
      multimodalMessage([{ type: 'text', text: 'x' }, validPart]),
      { role: 'user', content: 'plain last user' },
    ]),
    chatBody([
      { role: 'assistant', content: [{ type: 'text', text: 'x' }, validPart] },
    ]),
  ];

  for (const body of badBodies) {
    await expectStatus(chatRequest(relay, body), 400);
  }

  const take = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(take.status, 204);
  await take.arrayBuffer();
});

test('reports online only after recent authenticated valid take', async (t) => {
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    takeTimeoutMs: 50,
    onlineWindowMs: 200,
  });
  t.after(async () => {
    await relay.close();
  });

  assert.equal(relay.isOnline(), false);
  assert.equal(isRelayOnline(), null);

  await relay.start();
  assert.equal(relay.isOnline(), false);
  assert.equal(isRelayOnline(), false);

  await expectStatus(postJson(`${relay.publicUrl}/take`, {}), 401);
  await expectStatus(postJson(`${relay.publicUrl}/take`, {}, APP_AUTH), 401);
  await expectStatus(postJson(`${relay.publicUrl}/take`, { extra: 1 }, AGENT_AUTH), 400);
  await expectStatus(
    postJson(
      `${relay.publicUrl}/reply`,
      { id: 'x', session: SESSION, text: 'x' },
      AGENT_AUTH,
    ),
    404,
  );
  assert.equal(relay.isOnline(), false);
  assert.equal(isRelayOnline(), false);

  const take = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(take.status, 204);
  await take.arrayBuffer();
  assert.equal(relay.isOnline(), true);
  assert.equal(isRelayOnline(), true);

  await sleep(250);
  assert.equal(relay.isOnline(), false);
  assert.equal(isRelayOnline(), false);

  const again = await postJson(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(again.status, 204);
  await again.arrayBuffer();
  assert.equal(relay.isOnline(), true);

  await relay.close();
  assert.equal(relay.isOnline(), false);
  assert.equal(isRelayOnline(), null);
});
