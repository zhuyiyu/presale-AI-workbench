import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiApp } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

const hdr = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' });

test('DOC-VER-01: project/subtask isolation, ACL, full version history and 409 serverDocument', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'doc-owner', password: '{{SECRET_ownerpass}}', role: 'super_admin' });
  const other = createUser(db, { username: 'doc-other', password: '{{SECRET_otherpass}}', role: 'member' });
  const viewer = createUser(db, { username: 'doc-viewer', password: '{{SECRET_viewerpass}}', role: 'member' });
  const editor = createUser(db, { username: 'doc-editor', password: '{{SECRET_editorpass}}', role: 'member' });
  const token = (user: typeof owner) =>
    createUserApiToken(db, { userId: user.id, name: 'doc-test', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const tokOwner = token(owner), tokOther = token(other), tokViewer = token(viewer), tokEditor = token(editor);
  const { app } = createApiApp({ db, edition: 'enterprise' });
  const post = async (name: string, payload: Record<string, unknown>, tok = tokOwner) => {
    const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
      method: 'POST', headers: hdr(tok), body: JSON.stringify({ via: 'web', payload }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const getDoc = async (projectId: string, taskId?: string, tok = tokOwner) => {
    const qs = new URLSearchParams({ projectId });
    if (taskId) qs.set('taskId', taskId);
    const res = await app.request(`http://127.0.0.1/api/documents?${qs.toString()}`, { headers: hdr(tok) });
    return { status: res.status, body: (await res.json()) as any };
  };

  const p1 = (await post('project.create', { name: 'DOC 项目一' })).body.data.project.id as string;
  const p2 = (await post('project.create', { name: 'DOC 项目二' })).body.data.project.id as string;
  const t1 = (await post('task.create', { projectId: p1, title: '子任务一' })).body.data.task.id as string;
  const t2 = (await post('task.create', { projectId: p1, title: '子任务二' })).body.data.task.id as string;
  const t3 = (await post('task.create', { projectId: p2, title: '跨项目子任务' })).body.data.task.id as string;

  // Project doc, task doc and another task doc are isolated by (project_id, task_id)
  assert.equal((await post('doc.save', { projectId: p1, markdown: '# 项目文档', baseVersion: 0 })).status, 200);
  assert.equal((await post('doc.save', { projectId: p1, taskId: t1, markdown: '# T1 v1', baseVersion: 0 })).status, 200);
  assert.equal((await post('doc.save', { projectId: p1, taskId: t2, markdown: '# T2 v1', baseVersion: 0 })).status, 200);
  let doc = await getDoc(p1);
  assert.deepEqual([doc.status, doc.body.version, doc.body.markdown, doc.body.history.length, doc.body.history[0].markdown], [200, 1, '# 项目文档', 1, '# 项目文档']);
  doc = await getDoc(p1, t1);
  assert.deepEqual([doc.body.taskId, doc.body.version, doc.body.markdown, doc.body.history[0].markdown], [t1, 1, '# T1 v1', '# T1 v1']);
  assert.ok(typeof doc.body.history[0].created_at === 'string' && doc.body.history[0].created_at.length > 0);
  assert.equal((await getDoc(p1, t2)).body.markdown, '# T2 v1');

  // Cross-project taskId rejected on read and write (400/404), writes nothing
  assert.ok([400, 404].includes((await getDoc(p1, t3)).status));
  assert.ok([400, 404].includes((await post('doc.save', { projectId: p1, taskId: t3, markdown: '# BAD', baseVersion: 0 })).status));
  assert.ok([400, 404].includes((await post('doc.save', { projectId: p2, taskId: t1, markdown: '# BAD', baseVersion: 0 })).status));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM document_versions WHERE markdown = '# BAD'").get() as { n: number }).n, 0);
  assert.equal((await getDoc(p1, 'tsk_missing')).status, 404);

  // Permissions: non-member 404/403; shared viewer read ok / write 403; editor write ok
  assert.deepEqual([(await getDoc(p1, undefined, tokOther)).status, (await getDoc(p1, t1, tokOther)).status], [404, 404]);
  assert.equal((await post('doc.save', { projectId: p1, taskId: t1, markdown: '# NO', baseVersion: 1 }, tokOther)).status, 403);
  await post('project.share_member', { projectId: p1, userId: viewer.id, role: 'viewer' });
  await post('project.share_member', { projectId: p1, userId: editor.id, role: 'editor' });
  assert.equal((await getDoc(p1, t1, tokViewer)).status, 200);
  assert.equal((await post('doc.save', { projectId: p1, taskId: t1, markdown: '# NO', baseVersion: 1 }, tokViewer)).status, 403);

  const editorSave = await post('doc.save', { projectId: p1, taskId: t1, markdown: '# T1 v2', baseVersion: 1 }, tokEditor);
  assert.equal(editorSave.status, 200);
  assert.equal(editorSave.body.data.document.version, 2);
  const saveV3 = await post('doc.save', { projectId: p1, taskId: t1, markdown: '# T1 v3', baseVersion: 2 });
  assert.deepEqual([saveV3.status, saveV3.body.data.document.version, saveV3.body.data.history.map((h: any) => h.version)], [200, 3, [3, 2, 1]]);

  // Full history descending with content; project doc unaffected
  doc = await getDoc(p1, t1);
  assert.deepEqual(doc.body.history.map((h: any) => h.version), [3, 2, 1]);
  assert.deepEqual(doc.body.history.map((h: any) => h.markdown), ['# T1 v3', '# T1 v2', '# T1 v1']);
  assert.deepEqual([(await getDoc(p1)).body.version, (await getDoc(p1)).body.markdown], [1, '# 项目文档']);

  // Stale baseVersion -> 409 with serverDocument; remote v3 stays untouched
  const conflict = await post('doc.save', { projectId: p1, taskId: t1, markdown: '# LOCAL CHANGES', baseVersion: 1 });
  assert.deepEqual(
    [conflict.status, conflict.body.code, conflict.body.details.serverDocument.version, conflict.body.details.serverDocument.markdown],
    [409, 'version_conflict', 3, '# T1 v3']
  );
  doc = await getDoc(p1, t1);
  assert.deepEqual([doc.body.version, doc.body.markdown, doc.body.history.length], [3, '# T1 v3', 3]);

  // Merge based on server v3 -> v4 contains both, old versions kept
  const mergeMarkdown = '<<<<<<< 服务器版本 (v3)\n# T1 v3\n=======\n# LOCAL CHANGES\n>>>>>>> 本地修改\n';
  const merged = await post('doc.save', {
    projectId: p1, taskId: t1, markdown: mergeMarkdown, baseVersion: conflict.body.details.serverDocument.version,
  });
  assert.deepEqual([merged.status, merged.body.data.document.version], [200, 4]);
  doc = await getDoc(p1, t1);
  assert.match(doc.body.markdown, /T1 v3/);
  assert.match(doc.body.markdown, /LOCAL CHANGES/);
  assert.equal(doc.body.history.length, 4);

  // Overwrite based on server v4 -> v5 equals local only, history preserved
  const overwrite = await post('doc.save', { projectId: p1, taskId: t1, markdown: '# LOCAL OVERWRITE', baseVersion: 4 });
  assert.deepEqual([overwrite.status, overwrite.body.data.document.version], [200, 5]);
  doc = await getDoc(p1, t1);
  assert.deepEqual([doc.body.markdown, doc.body.history.map((h: any) => h.version)], ['# LOCAL OVERWRITE', [5, 4, 3, 2, 1]]);
  db.close();
});
