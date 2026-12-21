import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { buildConfig } from './http-adapters.mjs';
import { syncOnce } from './connectors.mjs';

function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded) return;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': typeof payload === 'string' ? 'text/plain' : 'application/json',
    ...headers,
  });
  res.end(text);
}

async function startLocalServer(handler) {
  const requests = [];
  let base = '';
  const server = http.createServer(async (req, res) => {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }
    const url = new URL(req.url, base || 'http://127.0.0.1');
    const record = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
      rawBody,
    };
    requests.push(record);
    try {
      await handler(record, res, requests);
    } catch (error) {
      sendJson(res, 500, `test handler error: ${error.message}`);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
  return {
    url: base,
    requests,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function withServer(handler, fn) {
  const server = await startLocalServer(handler);
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}

test('buildConfig is disabled by default and only uses explicit raw config', () => {
  const previous = process.env.TODOIST_API_TOKEN;
  process.env.TODOIST_API_TOKEN = 'ENV-SECRET-MUST-NOT-BE-READ';
  try {
    const disabled = buildConfig();
    assert.equal(disabled.siyuan.enabled, false);
    assert.equal(disabled.todoist.enabled, false);
    assert.equal(disabled.calendar.enabled, false);
    assert.equal(disabled.calendar.source, 'ical');
    assert.equal(disabled.calendar.icalText, undefined);
    assert.equal(typeof disabled.todoist.adapter.listTasks, 'function');
    assert.equal(typeof disabled.siyuan.adapter.getDoc, 'function');
    assert.equal(disabled.todoist.adapter.listInbox, undefined);
    assert.equal(disabled.siyuan.adapter.deleteDoc, undefined);

    const explicit = buildConfig({
      now: '2026-12-18T00:00:00.000Z',
      todoist: {
        enabled: true,
        projectId: 'proj-1',
        localProjectId: 'local-1',
        apiToken: 'EXPLICIT-TODOIST-SECRET',
      },
      siyuan: {
        enabled: true,
        notebookId: 'nb-1',
        rootPath: 'workdashboard',
        token: 'EXPLICIT-SIYUAN-SECRET',
      },
      calendar: {
        enabled: true,
        icalText: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR',
      },
    });
    assert.equal(explicit.siyuan.enabled, true);
    assert.equal(explicit.todoist.enabled, true);
    assert.equal(explicit.calendar.enabled, true);
    assert.equal(explicit.siyuan.rootPath, '/workdashboard');
    assert.equal(explicit.todoist.projectId, 'proj-1');
    assert.equal(explicit.todoist.localProjectId, 'local-1');
    assert.equal(explicit.now, '2026-12-18T00:00:00.000Z');
    assert.equal(explicit.calendar.icalText, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR');
    assert.equal(JSON.stringify(explicit).includes('EXPLICIT-TODOIST-SECRET'), false);
    assert.equal(JSON.stringify(explicit).includes('EXPLICIT-SIYUAN-SECRET'), false);
    assert.equal(JSON.stringify(explicit).includes('ENV-SECRET-MUST-NOT-BE-READ'), false);
  } finally {
    if (previous === undefined) delete process.env.TODOIST_API_TOKEN;
    else process.env.TODOIST_API_TOKEN = previous;
  }
});

test('Todoist adapter paginates dedicated project only, includes completed state, and never reads inbox', async () => {
  await withServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer todo-secret');
    if (req.method === 'GET' && req.path === '/api/v1/tasks') {
      if (req.query.project_id !== 'proj') return sendJson(res, 400, { error: 'bad project' });
      if (req.query.cursor === 'active-page-2') {
        return sendJson(res, 200, {
          results: [
            { id: 'a2', project_id: 'proj', content: 'second', updated_at: '2026-12-02T00:00:00Z' },
            { id: 'inbox-leak', project_id: 'inbox', content: 'must be ignored' },
          ],
          next_cursor: null,
        });
      }
      return sendJson(res, 200, {
        results: [
          { id: 'a1', project_id: 'proj', content: 'first', due: { date: '2026-12-01' }, updated_at: '2026-12-01T00:00:00Z' },
        ],
        next_cursor: 'active-page-2',
      });
    }
    if (req.method === 'GET' && req.path === '/api/v1/tasks/completed/by_completion_date') {
      if (req.query.project_id !== 'proj') return sendJson(res, 400, { error: 'bad project' });
      assert.ok(req.query.since);
      assert.ok(req.query.until);
      if (req.query.cursor === 'done-page-2') {
        return sendJson(res, 200, {
          items: [{ id: 'd2', project_id: 'proj', content: 'done second', checked: false, completed_at: '2026-12-04T00:00:00Z' }],
          next_cursor: null,
        });
      }
      return sendJson(res, 200, {
        items: [{ id: 'd1', project_id: 'proj', content: 'done first', checked: false, completed_at: '2026-12-03T00:00:00Z' }],
        next_cursor: 'done-page-2',
      });
    }
    return sendJson(res, 404, { error: 'unexpected' });
  }, async server => {
    const cfg = buildConfig({
      todoist: {
        enabled: true,
        baseUrl: `${server.url}/api/v1`,
        apiToken: 'todo-secret',
        projectId: 'proj',
        now: '2026-12-18T00:00:00Z',
      },
    });
    const adapter = cfg.todoist.adapter;
    const tasks = await adapter.listTasks({ projectId: 'proj' });
    assert.deepEqual(tasks.map(task => task.id).sort(), ['a1', 'a2', 'd1', 'd2']);
    const byId = new Map(tasks.map(task => [task.id, task]));
    assert.equal(byId.get('a1').status, 'todo');
    assert.equal(byId.get('d1').status, 'done');
    assert.equal(byId.get('d1').completed, true);
    assert.equal(byId.get('d1').checked, true);
    assert.equal(byId.get('d1').completed_at, '2026-12-03T00:00:00Z');
    assert.equal(byId.get('inbox-leak'), undefined);

    assert.ok(server.requests.every(req => req.query.project_id === 'proj'));
    assert.ok(server.requests.every(req => !req.path.includes('inbox')));
    assert.equal(server.requests.filter(req => req.query.cursor === 'active-page-2').length, 1);
    assert.equal(server.requests.filter(req => req.query.cursor === 'done-page-2').length, 1);

    const before = server.requests.length;
    await assert.rejects(
      () => adapter.listTasks({ projectId: 'other' }),
      error => error.status === 409 && error.code === 'conflict',
    );
    await assert.rejects(
      () => adapter.listTasks({}),
      error => error.status === 409 && error.code === 'conflict',
    );
    assert.equal(server.requests.length, before);
  });
});

test('Todoist adapter deduplicates mutations, rechecks ownership, and completes/reopens', async () => {
  const tasks = new Map([
    ['owned', { id: 'owned', project_id: 'proj', content: 'old', checked: false, updated_at: '2026-12-01T00:00:00Z' }],
    ['foreign', { id: 'foreign', project_id: 'other', content: 'FOREIGN-SECRET-CONTENT', checked: false }],
    ['doneOwned', { id: 'doneOwned', project_id: 'proj', content: 'finished', checked: true, completed_at: '2026-12-02T00:00:00Z' }],
  ]);
  await withServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer todo-secret');
    if (req.method === 'POST' && req.path === '/api/v1/tasks') {
      return sendJson(res, 200, {
        id: 'created-1',
        project_id: req.body.project_id,
        content: req.body.content,
        due: req.body.due_date ? { date: req.body.due_date } : null,
        updated_at: '2026-12-18T00:00:00Z',
      });
    }
    const taskMatch = req.path.match(/^\/api\/v1\/tasks\/([^/]+)$/);
    const actionMatch = req.path.match(/^\/api\/v1\/tasks\/([^/]+)\/(close|reopen)$/);
    if (actionMatch && req.method === 'POST') {
      const [, id, action] = actionMatch;
      const task = tasks.get(id);
      if (!task) return sendJson(res, 404, { error: 'not found' });
      if (action === 'close') {
        task.checked = true;
        task.completed_at = '2026-12-18T00:00:00Z';
      } else {
        task.checked = false;
        delete task.completed_at;
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (taskMatch && req.method === 'GET') {
      const task = tasks.get(taskMatch[1]);
      if (!task) return sendJson(res, 404, { error: 'not found' });
      return sendJson(res, 200, task);
    }
    if (taskMatch && req.method === 'POST') {
      const task = tasks.get(taskMatch[1]);
      if (!task) return sendJson(res, 404, { error: 'not found' });
      if (req.body.content !== undefined) task.content = req.body.content;
      if (req.body.due_date !== undefined) task.due = { date: req.body.due_date };
      task.updated_at = '2026-12-18T01:00:00Z';
      return sendJson(res, 200, task);
    }
    if (req.method === 'GET' && req.path === '/api/v1/tasks/completed/by_completion_date') {
      return sendJson(res, 200, {
        items: [...tasks.values()].filter(task => task.checked && task.project_id === 'proj'),
        next_cursor: null,
      });
    }
    return sendJson(res, 404, { error: 'unexpected' });
  }, async server => {
    const adapter = buildConfig({
      todoist: {
        enabled: true,
        baseUrl: `${server.url}/api/v1`,
        apiToken: 'todo-secret',
        projectId: 'proj',
        now: '2026-12-18T00:00:00Z',
      },
    }).todoist.adapter;

    const firstCreate = await adapter.createTask(
      { title: 'Buy milk', due: '2026-12-20', projectId: 'proj' },
      { requestId: 'create-req-1', projectId: 'proj' },
    );
    const secondCreate = await adapter.createTask(
      { title: 'Buy milk', due: '2026-12-20', projectId: 'proj' },
      { requestId: 'create-req-1', projectId: 'proj' },
    );
    assert.equal(firstCreate.id, 'created-1');
    assert.equal(secondCreate.id, 'created-1');
    const createCalls = server.requests.filter(req => req.method === 'POST' && req.path === '/api/v1/tasks');
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].headers['x-request-id'], 'create-req-1');
    assert.equal(createCalls[0].body.project_id, 'proj');
    assert.equal(createCalls[0].body.content, 'Buy milk');
    assert.equal(createCalls[0].body.due_date, '2026-12-20');

    const beforeForeign = server.requests.length;
    await assert.rejects(
      () => adapter.updateTask('foreign', { title: 'hacked' }, { requestId: 'foreign-req', projectId: 'proj' }),
      error => {
        assert.equal(error.status, 409);
        assert.equal(error.code, 'conflict');
        assert.equal(error.message.includes('FOREIGN-SECRET-CONTENT'), false);
        assert.equal(error.message.includes('todo-secret'), false);
        return true;
      },
    );
    assert.equal(server.requests.length, beforeForeign + 1);
    assert.equal(server.requests[beforeForeign].method, 'GET');
    assert.equal(server.requests.some(req => req.method === 'POST' && req.path === '/api/v1/tasks/foreign'), false);

    const updated = await adapter.updateTask(
      'owned',
      { title: 'new title', due: '2026-12-25', status: 'todo' },
      { requestId: 'update-req-1', projectId: 'proj' },
    );
    assert.equal(updated.status, 'todo');
    assert.equal(updated.content, 'new title');
    assert.equal(updated.checked, false);
    const ownedMutations = server.requests.filter(req =>
      req.method === 'POST' && (req.path === '/api/v1/tasks/owned' || req.path === '/api/v1/tasks/owned/reopen')
    );
    assert.equal(ownedMutations.length, 2);
    assert.ok(ownedMutations.every(req => req.headers['x-request-id'] === 'update-req-1'));
    assert.ok(ownedMutations.some(req => req.path === '/api/v1/tasks/owned/reopen'));
    assert.equal(server.requests.some(req => req.method === 'GET' && req.path === '/api/v1/tasks/owned'), true);

    const completed = await adapter.completeTask('owned', {
      completedAt: '2026-12-18T02:00:00Z',
      projectId: 'proj',
      requestId: 'complete-req-1',
    });
    assert.equal(completed.status, 'done');
    assert.equal(completed.completed, true);
    assert.equal(completed.completed_at, '2026-12-18T02:00:00Z');
    const closeCalls = server.requests.filter(req => req.method === 'POST' && req.path === '/api/v1/tasks/owned/close');
    assert.equal(closeCalls.length, 1);
    assert.equal(closeCalls[0].headers['x-request-id'], 'complete-req-1');

    const completedAgain = await adapter.completeTask('owned', {
      completedAt: '2026-12-18T02:00:00Z',
      projectId: 'proj',
      requestId: 'complete-req-1',
    });
    assert.equal(completedAgain.status, 'done');
    assert.equal(server.requests.filter(req => req.method === 'POST' && req.path === '/api/v1/tasks/owned/close').length, 1);

    const reopened = await adapter.reopenTask('doneOwned', { projectId: 'proj', requestId: 'reopen-req-1' });
    assert.equal(reopened.status, 'todo');
    assert.equal(reopened.completed, false);
    const reopenCalls = server.requests.filter(req => req.method === 'POST' && req.path === '/api/v1/tasks/doneOwned/reopen');
    assert.equal(reopenCalls.length, 1);
    assert.equal(reopenCalls[0].headers['x-request-id'], 'reopen-req-1');

    const createCount = createCalls.length;
    await assert.rejects(
      () => adapter.createTask({ title: 'x', projectId: 'inbox' }, { requestId: 'bad', projectId: 'inbox' }),
      error => error.status === 409 && error.code === 'conflict',
    );
    assert.equal(server.requests.filter(req => req.method === 'POST' && req.path === '/api/v1/tasks').length, createCount);
  });
});

test('HTTP adapter rejects redirects, enforces timeouts, and redacts errors', async () => {
  await withServer((req, res) => {
    if (req.path === '/api/v1/tasks') {
      res.writeHead(302, { location: '/api/v1/inbox' });
      res.end();
      return;
    }
    return sendJson(res, 500, 'LEAKED-RESPONSE-BODY-AND-SECRET');
  }, async server => {
    const adapter = buildConfig({
      todoist: {
        enabled: true,
        baseUrl: `${server.url}/api/v1`,
        apiToken: 'TOKEN-MUST-NOT-LEAK',
        projectId: 'proj',
      },
    }).todoist.adapter;
    await assert.rejects(
      () => adapter.listTasks({ projectId: 'proj' }),
      error => {
        assert.match(error.message, /redirect rejected/i);
        assert.equal(error.message.includes('TOKEN-MUST-NOT-LEAK'), false);
        assert.equal(error.message.includes('LEAKED-RESPONSE-BODY'), false);
        return true;
      },
    );
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests.some(req => req.path.includes('inbox')), false);
  });

  await withServer(async (req, res) => {
    await new Promise(resolve => setTimeout(resolve, 250));
    sendJson(res, 200, { results: [], next_cursor: null });
  }, async server => {
    const adapter = buildConfig({
      todoist: {
        enabled: true,
        baseUrl: `${server.url}/api/v1`,
        apiToken: 'TOKEN-MUST-NOT-LEAK',
        projectId: 'proj',
        timeoutMs: 40,
      },
    }).todoist.adapter;
    await assert.rejects(
      () => adapter.listTasks({ projectId: 'proj' }),
      error => /timed out/i.test(error.message) && !error.message.includes('TOKEN-MUST-NOT-LEAK'),
    );
  });

  await withServer((req, res) => {
    sendJson(res, 500, 'LEAKED-RESPONSE-BODY-AND-SECRET');
  }, async server => {
    const adapter = buildConfig({
      todoist: {
        enabled: true,
        baseUrl: `${server.url}/api/v1`,
        apiToken: 'TOKEN-MUST-NOT-LEAK',
        projectId: 'proj',
      },
    }).todoist.adapter;
    await assert.rejects(
      () => adapter.listTasks({ projectId: 'proj' }),
      error => {
        assert.equal(error.status, 500);
        assert.equal(error.message.includes('TOKEN-MUST-NOT-LEAK'), false);
        assert.equal(error.message.includes('LEAKED-RESPONSE-BODY'), false);
        return true;
      },
    );
  });
});

test('SiYuan adapter manages only dedicated notebook/root docs with version, block, and readback guards', async () => {
  const docs = new Map();
  let nextId = 1;
  let corruptNextUpdate = false;

  await withServer((req, res) => {
    assert.equal(req.headers.authorization, 'Token sy-secret');
    if (req.path === '/api/filetree/getDoc') {
      if (req.body?.id === 'boom') return sendJson(res, 500, 'LEAKED-SIYUAN-BODY sy-secret');
      if (req.body?.id === 'redirect-me') {
        res.writeHead(302, { location: '/api/filetree/getDoc' });
        res.end();
        return;
      }
      const doc = docs.get(req.body?.id);
      if (!doc) return sendJson(res, 200, { code: 3, msg: '' });
      return sendJson(res, 200, {
        code: 0,
        data: {
          id: doc.id,
          box: doc.box,
          path: doc.path,
          updated: doc.revision,
        },
      });
    }
    if (req.path === '/api/export/exportMdContent') {
      const doc = docs.get(req.body?.id);
      if (!doc) return sendJson(res, 200, { code: -1, msg: 'not found' });
      return sendJson(res, 200, {
        code: 0,
        data: { hPath: doc.path, content: doc.markdown },
      });
    }
    if (req.path === '/api/filetree/createDocWithMd') {
      const id = `srv-generated-${nextId++}`;
      docs.set(id, {
        id,
        box: req.body.notebook,
        path: req.body.path,
        markdown: req.body.markdown,
        revision: 1,
      });
      return sendJson(res, 200, { code: 0, data: id });
    }
    if (req.path === '/api/block/updateBlock') {
      const doc = docs.get(req.body?.id);
      if (!doc) return sendJson(res, 200, { code: -1, msg: 'not found' });
      doc.markdown = corruptNextUpdate ? 'CORRUPTED-BY-SERVER' : req.body.data;
      doc.revision += 1;
      return sendJson(res, 200, { code: 0, data: [] });
    }
    if (req.path.includes('remove') || req.path.includes('delete')) {
      return sendJson(res, 500, 'DELETE MUST NEVER BE CALLED');
    }
    return sendJson(res, 404, { error: 'unexpected' });
  }, async server => {
    const adapter = buildConfig({
      siyuan: {
        enabled: true,
        baseUrl: server.url,
        token: 'sy-secret',
        notebookId: 'nb',
        rootPath: '/wd',
      },
    }).siyuan.adapter;

    assert.equal(await adapter.getDoc('missing'), null);

    const created = await adapter.createDoc({
      id: 'fixed-from-connector',
      notebookId: 'nb',
      path: '/wd/projects/p1.md',
      markdown: '# P1\n\nBody',
      blocks: [],
    });
    assert.equal(created.id, 'srv-generated-1');
    assert.equal(created.path, '/wd/projects/p1.md');
    assert.equal(created.markdown, '# P1\n\nBody');
    const createReq = server.requests.find(req => req.path === '/api/filetree/createDocWithMd');
    assert.equal(createReq.body.notebook, 'nb');
    assert.equal(createReq.body.path, '/wd/projects/p1.md');
    assert.equal(createReq.body.markdown, '# P1\n\nBody');
    assert.equal(Object.prototype.hasOwnProperty.call(createReq.body, 'id'), false);
    assert.ok(server.requests.some(req => req.path === '/api/filetree/getDoc' && req.body?.id === 'srv-generated-1'));
    assert.ok(server.requests.some(req => req.path === '/api/export/exportMdContent' && req.body?.id === 'srv-generated-1'));

    const fetched = await adapter.getDoc('srv-generated-1');
    assert.equal(fetched.markdown, '# P1\n\nBody');
    assert.ok(fetched.revision);

    const updated = await adapter.updateDoc('srv-generated-1', {
      markdown: '# P1\n\nBody updated',
      baseRevision: fetched.revision,
      blocks: [],
    });
    assert.equal(updated.markdown, '# P1\n\nBody updated');
    const updateReq = server.requests.find(req => req.path === '/api/block/updateBlock');
    assert.deepEqual(updateReq.body, {
      id: 'srv-generated-1',
      dataType: 'markdown',
      data: '# P1\n\nBody updated',
    });

    docs.get('srv-generated-1').markdown = '# P1\n\nExternal change';
    const updateCountBefore = server.requests.filter(req => req.path === '/api/block/updateBlock').length;
    await assert.rejects(
      () => adapter.updateDoc('srv-generated-1', {
        markdown: '# P1\n\nOverwrite',
        baseRevision: updated.revision,
        blocks: [],
      }),
      error => error.status === 409 && error.code === 'conflict' && error.reason === 'remote_changed',
    );
    assert.equal(
      server.requests.filter(req => req.path === '/api/block/updateBlock').length,
      updateCountBefore,
    );

    const withProtected = await adapter.createDoc({
      notebookId: 'nb',
      path: '/wd/projects/p2.md',
      markdown: '# P2\n\n{{select * from blocks}}\n\n{: id="x"}',
      blocks: [],
    });
    await assert.rejects(
      () => adapter.updateDoc(withProtected.id, {
        markdown: '# P2 changed',
        baseRevision: withProtected.revision,
        blocks: [],
      }),
      error => error.status === 409 && error.reason === 'unknown_block',
    );
    const protectedUpdate = await adapter.updateDoc(withProtected.id, {
      markdown: '# P2 changed\n\n{{select * from blocks}}\n\n{: id="x"}',
      baseRevision: withProtected.revision,
      blocks: [],
    });
    assert.match(protectedUpdate.markdown, /\{\{select \* from blocks\}\}/);

    docs.set('outside', {
      id: 'outside',
      box: 'nb',
      path: '/elsewhere/doc.md',
      markdown: 'outside content',
      revision: 1,
    });
    const outside = await adapter.getDoc('outside');
    assert.equal(outside, null);
    await assert.rejects(
      () => adapter.updateDoc('outside', {
        markdown: 'overwrite outside',
        baseRevision: 'irrelevant',
        blocks: [],
      }),
      error => error.status === 409 && error.reason === 'path_scope',
    );

    docs.set('other-notebook', {
      id: 'other-notebook',
      box: 'nb-other',
      path: '/wd/doc.md',
      markdown: 'other notebook content',
      revision: 1,
    });
    assert.equal(await adapter.getDoc('other-notebook'), null);
    await assert.rejects(
      () => adapter.updateDoc('other-notebook', {
        markdown: 'overwrite other notebook',
        baseRevision: 'whatever',
        blocks: [],
      }),
      error => error.status === 409 && error.reason === 'notebook_scope',
    );

    const createCountBefore = server.requests.filter(req => req.path === '/api/filetree/createDocWithMd').length;
    await assert.rejects(
      () => adapter.createDoc({ notebookId: 'nb', path: '/outside.md', markdown: 'x' }),
      error => error.status === 409 && error.reason === 'path_scope',
    );
    await assert.rejects(
      () => adapter.createDoc({ notebookId: 'nb-other', path: '/wd/doc.md', markdown: 'x' }),
      error => error.status === 409 && error.reason === 'notebook_scope',
    );
    assert.equal(server.requests.filter(req => req.path === '/api/filetree/createDocWithMd').length, createCountBefore);

    const mismatchDoc = await adapter.createDoc({
      notebookId: 'nb',
      path: '/wd/projects/p3.md',
      markdown: 'stable',
      blocks: [],
    });
    corruptNextUpdate = true;
    const updateCountBeforeMismatch = server.requests.filter(req => req.path === '/api/block/updateBlock').length;
    await assert.rejects(
      () => adapter.updateDoc(mismatchDoc.id, {
        markdown: 'new stable',
        baseRevision: mismatchDoc.revision,
        blocks: [],
      }),
      error => error.status === 409 && error.reason === 'readback_mismatch',
    );
    corruptNextUpdate = false;
    assert.equal(server.requests.filter(req => req.path === '/api/block/updateBlock').length, updateCountBeforeMismatch + 1);

    await assert.rejects(
      () => adapter.getDoc('boom'),
      error => {
        assert.equal(error.message.includes('LEAKED-SIYUAN-BODY'), false);
        assert.equal(error.message.includes('sy-secret'), false);
        return true;
      },
    );
    const redirectBefore = server.requests.length;
    await assert.rejects(
      () => adapter.getDoc('redirect-me'),
      error => /redirect rejected/i.test(error.message),
    );
    assert.equal(server.requests.length, redirectBefore + 1);

    assert.equal(adapter.deleteDoc, undefined);
    assert.equal(adapter.removeDoc, undefined);
    assert.equal(server.requests.some(req => req.path.includes('remove') || req.path.includes('delete')), false);
  });
});

test('buildConfig output works with syncOnce local contract: calendar and SiYuan actual id persistence', async () => {
  const icalText = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:evt-1',
    'DTSTART:20261218T090000Z',
    'DTEND:20261218T100000Z',
    'SUMMARY:Local event',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const db = new DatabaseSync(':memory:');
  const calendarConfig = buildConfig({
    now: '2026-12-18T00:00:00.000Z',
    calendar: { enabled: true, icalText },
  });
  const first = await syncOnce(db, calendarConfig);
  assert.equal(first.calendar.enabled, true);
  assert.equal(first.calendar.imported, 1);
  assert.equal(first.calendar.errors, 0);
  const second = await syncOnce(db, calendarConfig);
  assert.equal(second.calendar.imported, 0);
  assert.equal(second.calendar.deduped, 1);

  db.prepare('UPDATE app_state SET data = ? WHERE id = 1').run(JSON.stringify({
    revision: 0,
    projects: [{ id: 'p1', name: 'Project 1' }],
    tasks: [],
    notes: [],
    events: [],
    inbox: [],
    settings: {},
  }));
  db.prepare(
    'INSERT INTO document_versions (project_id, task_id, version, markdown) VALUES (?, ?, ?, ?)'
  ).run('p1', '', 1, '# Project 1\n\nLocal body');

  const docs = new Map();
  let nextId = 1;
  await withServer((req, res) => {
    if (req.path === '/api/filetree/getDoc') {
      const doc = docs.get(req.body?.id);
      if (!doc) return sendJson(res, 200, { code: 3, msg: '' });
      return sendJson(res, 200, {
        code: 0,
        data: { id: doc.id, box: doc.box, path: doc.path, updated: doc.revision },
      });
    }
    if (req.path === '/api/export/exportMdContent') {
      const doc = docs.get(req.body?.id);
      if (!doc) return sendJson(res, 200, { code: -1, msg: 'not found' });
      return sendJson(res, 200, { code: 0, data: { hPath: doc.path, content: doc.markdown } });
    }
    if (req.path === '/api/filetree/createDocWithMd') {
      const id = `actual-siyuan-${nextId++}`;
      docs.set(id, {
        id,
        box: req.body.notebook,
        path: req.body.path,
        markdown: req.body.markdown,
        revision: 1,
      });
      return sendJson(res, 200, { code: 0, data: id });
    }
    return sendJson(res, 404, { error: 'unexpected' });
  }, async server => {
    const config = buildConfig({
      now: '2026-12-18T00:00:00.000Z',
      siyuan: {
        enabled: true,
        baseUrl: server.url,
        token: 'sy-secret',
        notebookId: 'nb',
        rootPath: '/wd',
      },
    });
    const result = await syncOnce(db, config);
    assert.equal(result.siyuan.enabled, true);
    assert.equal(result.siyuan.documents.created, 1);
    assert.equal(result.siyuan.documents.errors, 0);
    const mapping = db.prepare(
      "SELECT doc_id, path FROM connector_documents WHERE connector = 'siyuan' AND doc_key = 'project:p1'"
    ).get();
    assert.equal(mapping.doc_id, 'actual-siyuan-1');
    assert.equal(mapping.path, '/wd/projects/p1.md');
  });
  db.close();
});

test('buildConfig output works with syncOnce local contract: Todoist pull only dedicated project', async () => {
  const db = new DatabaseSync(':memory:');
  await withServer((req, res) => {
    if (req.method === 'GET' && req.path === '/api/v1/tasks') {
      assert.equal(req.query.project_id, 'proj');
      return sendJson(res, 200, {
        results: [
          { id: 't1', project_id: 'proj', content: 'Remote one', updated_at: '2026-12-01T00:00:00Z' },
          { id: 'inbox1', project_id: 'inbox', content: 'Inbox item' },
        ],
        next_cursor: null,
      });
    }
    if (req.method === 'GET' && req.path === '/api/v1/tasks/completed/by_completion_date') {
      assert.equal(req.query.project_id, 'proj');
      return sendJson(res, 200, {
        items: [
          { id: 't2', project_id: 'proj', content: 'Remote done', checked: false, completed_at: '2026-12-02T00:00:00Z' },
        ],
        next_cursor: null,
      });
    }
    return sendJson(res, 404, { error: 'unexpected' });
  }, async server => {
    const config = buildConfig({
      now: '2026-12-18T00:00:00.000Z',
      todoist: {
        enabled: true,
        baseUrl: `${server.url}/api/v1`,
        apiToken: 'todo-secret',
        projectId: 'proj',
        localProjectId: 'local',
      },
    });
    const result = await syncOnce(db, config);
    assert.equal(result.todoist.enabled, true);
    assert.equal(result.todoist.createdLocal, 2);
    assert.equal(result.todoist.pulled, 2);
    assert.equal(result.todoist.errors, 0);
    // State is stored as JSON in app_state; verify the imported dedicated-project tasks.
    const state = JSON.parse(db.prepare('SELECT data FROM app_state WHERE id = 1').get().data);
    const ids = state.tasks.map(task => task.id).sort();
    assert.deepEqual(ids, ['todoist:t1', 'todoist:t2']);
    assert.equal(state.tasks.find(task => task.id === 'todoist:t2').status, 'done');
    assert.equal(state.tasks.some(task => task.id === 'todoist:inbox1'), false);
  });
  db.close();
});
