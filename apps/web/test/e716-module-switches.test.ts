import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  formatModuleToggleFailure,
  saveModuleToggle,
} from '../src/views/SettingsView';

const WEB_SRC_DIR = resolve(import.meta.dirname, '../src');

type Calls = 'pref' | 'policy' | 'restore' | 'refresh' | 'read' | 'error';

function makeIo(options: {
  failPref?: Error;
  failPolicy?: Error;
  failRestore?: Error;
  failRefresh?: Error;
  failRead?: Error;
  effective?: boolean;
  sessionCurrent?: boolean | boolean[];
  calls?: Calls[];
}) {
  const calls = options.calls ?? [];
  const failures: unknown[] = [];
  const restored: Array<Record<string, boolean>> = [];
  const savedPrefs: Array<Record<string, boolean>> = [];
  let sessionChecks = 0;
  const isSessionCurrent = () => {
    if (options.sessionCurrent === false) return false;
    if (Array.isArray(options.sessionCurrent)) {
      const value = options.sessionCurrent[sessionChecks] ?? true;
      sessionChecks += 1;
      return value;
    }
    return true;
  };
  const io = {
    savePreference: async (next: Record<string, boolean>) => {
      calls.push('pref');
      savedPrefs.push(next);
      if (options.failPref) throw options.failPref;
    },
    savePolicy: async () => {
      calls.push('policy');
      if (options.failPolicy) throw options.failPolicy;
    },
    restorePreference: async (previous: Record<string, boolean>) => {
      calls.push('restore');
      restored.push(previous);
      if (options.failRestore) throw options.failRestore;
    },
    refreshActor: async () => {
      calls.push('refresh');
      if (options.failRefresh) throw options.failRefresh;
    },
    readEffective: async () => {
      calls.push('read');
      if (options.failRead) throw options.failRead;
      return options.effective ?? false;
    },
    isSessionCurrent,
    onError: (failure: unknown) => {
      calls.push('error');
      failures.push(failure);
    },
  };
  return { io, calls, failures, restored, savedPrefs };
}

test('e716 toggle: single switch updates only its own key and saves both stores in order', async () => {
  const { io, calls, failures, savedPrefs, restored } = makeIo({});
  const ok = await saveModuleToggle('learning', false, { learning: true, news: true }, io);
  assert.equal(ok, true);
  assert.deepEqual(calls, ['pref', 'policy']);
  assert.deepEqual(savedPrefs, [{ learning: false, news: true }]);
  assert.deepEqual(restored, []);
  assert.deepEqual(failures, []);
});

test('e716 toggle: second save failure rolls back first store, refreshes actor and reports error', async () => {
  const failure = new Error('policy update denied');
  const { io, calls, failures, savedPrefs, restored } = makeIo({
    failPolicy: failure,
    effective: false,
    calls: [],
  });
  const ok = await saveModuleToggle('news', true, { learning: true, news: false }, io);
  assert.equal(ok, false);
  assert.deepEqual(savedPrefs, [{ learning: true, news: true }]);
  assert.deepEqual(restored, [{ learning: true, news: false }]);
  assert.deepEqual(calls, ['pref', 'policy', 'restore', 'refresh', 'read', 'error']);
  assert.deepEqual(failures, [
    {
      error: failure,
      preferenceRollback: 'restored',
      actorRefresh: 'ok',
      effective: false,
      requested: true,
    },
  ]);
  assert.equal(
    formatModuleToggleFailure(failures[0] as Parameters<typeof formatModuleToggleFailure>[0]),
    '模块开关未保存，已恢复原状态，请稍后重试'
  );
});

test('e716 toggle: first save failure never writes policy and refreshes actor state', async () => {
  const failure = new Error('settings save failed');
  const { io, calls, failures, restored } = makeIo({
    failPref: failure,
    effective: false,
    calls: [],
  });
  const ok = await saveModuleToggle('learning', true, { learning: false, news: true }, io);
  assert.equal(ok, false);
  assert.deepEqual(calls, ['pref', 'refresh', 'read', 'error']);
  assert.deepEqual(restored, []);
  assert.equal((failures[0] as { error?: unknown; preferenceRollback?: string }).error, failure);
  assert.equal(
    (failures[0] as { preferenceRollback?: string }).preferenceRollback,
    'not_needed'
  );
  assert.equal(
    formatModuleToggleFailure(failures[0] as Parameters<typeof formatModuleToggleFailure>[0]),
    '模块开关未保存，已保持原状态，请稍后重试'
  );
});

test('e716 toggle: rollback and refresh failures do not hide the original save error', async () => {
  const failure = new Error('policy save failed');
  const { io, calls, failures } = makeIo({
    failPolicy: failure,
    failRestore: new Error('rollback failed'),
    failRefresh: new Error('actor refresh failed'),
    calls: [],
  });
  const ok = await saveModuleToggle('news', false, { learning: true, news: true }, io);
  assert.equal(ok, false);
  assert.deepEqual(calls, ['pref', 'policy', 'restore', 'refresh', 'error']);
  assert.deepEqual(failures, [
    {
      error: failure,
      preferenceRollback: 'failed',
      actorRefresh: 'failed',
      effective: null,
      requested: false,
    },
  ]);
  assert.equal(
    formatModuleToggleFailure(failures[0] as Parameters<typeof formatModuleToggleFailure>[0]),
    '模块开关保存失败，状态未完全确认，请刷新页面核对'
  );
});

test('e716 toggle: ambiguous commit and unreadable actor state never claim restored', async () => {
  const failure = new Error('response lost');
  const ambiguous = makeIo({
    failPolicy: failure,
    effective: true,
    calls: [],
  });
  assert.equal(
    await saveModuleToggle('learning', true, { learning: false, news: true }, ambiguous.io),
    false
  );
  assert.equal(
    formatModuleToggleFailure(
      ambiguous.failures[0] as Parameters<typeof formatModuleToggleFailure>[0]
    ),
    '模块开关响应异常，已按账号当前状态同步，请刷新核对'
  );

  const unreadable = makeIo({
    failPolicy: failure,
    failRead: new Error('me unavailable'),
    calls: [],
  });
  assert.equal(
    await saveModuleToggle('learning', true, { learning: false, news: true }, unreadable.io),
    false
  );
  const outcome = unreadable.failures[0] as {
    actorRefresh?: string;
    effective?: boolean | null;
  };
  assert.equal(outcome.actorRefresh, 'ok');
  assert.equal(outcome.effective, null);
  assert.equal(
    formatModuleToggleFailure(
      unreadable.failures[0] as Parameters<typeof formatModuleToggleFailure>[0]
    ),
    '模块开关保存失败，状态未完全确认，请刷新页面核对'
  );
});

test('e716 toggle: account switch during save or recovery leaves new account untouched', async () => {
  const switchedBeforePolicy = makeIo({
    failPolicy: new Error('stale'),
    sessionCurrent: [true, false],
    calls: [],
  });
  assert.equal(
    await saveModuleToggle('learning', true, { learning: false, news: true }, switchedBeforePolicy.io),
    false
  );
  assert.deepEqual(switchedBeforePolicy.calls, ['pref', 'policy']);
  assert.deepEqual(switchedBeforePolicy.failures, []);

  const switchedBeforeRefresh = makeIo({
    failPolicy: new Error('stale'),
    sessionCurrent: [true, true, false],
    calls: [],
  });
  assert.equal(
    await saveModuleToggle('learning', true, { learning: false, news: true }, switchedBeforeRefresh.io),
    false
  );
  assert.deepEqual(switchedBeforeRefresh.calls, ['pref', 'policy', 'restore']);
  assert.deepEqual(switchedBeforeRefresh.failures, []);
});

test('e716 UI: sidebar and settings reuse the shared effective selector and state copy', () => {
  const appSrc = readFileSync(resolve(WEB_SRC_DIR, 'App.tsx'), 'utf8');
  const settingsSrc = readFileSync(resolve(WEB_SRC_DIR, 'views/SettingsView.tsx'), 'utf8');

  assert.ok(appSrc.includes('resolveModuleEnabled'), 'App sidebar must use shared module selector');
  assert.ok(
    !appSrc.includes('modulesPref'),
    'App sidebar must not derive module visibility from legacy settings.modules'
  );
  assert.ok(appSrc.includes('resolveModuleEnabled(actor'), 'App must resolve module state from actor');
  assert.ok(appSrc.includes('settingsLoaded'), 'App must hide modules while settings are loading');

  assert.ok(
    settingsSrc.includes('resolveModuleEnabled'),
    'Settings switches must use the same effective selector as sidebar and RBAC'
  );
  assert.ok(settingsSrc.includes('显示每日一知'), 'Daily learning setting must name the sidebar outcome');
  assert.ok(settingsSrc.includes('显示新闻'), 'News setting must name the sidebar outcome');
  assert.ok(
    settingsSrc.includes('每天最多生成 4 张学习卡片，每张调用一次助手，会占用助手额度。'),
    'Learning row must explain real task/quota usage in short secondary text'
  );
  assert.ok(
    settingsSrc.includes('每篇新闻摘要调用一次助手，会占用助手额度；采集和阅读不消耗。'),
    'News row must explain per-summary assistant usage and free collection/reading'
  );
  assert.ok(
    settingsSrc.includes('saveModuleToggle('),
    'Module toggles must use the rollback/refresh failure-handling helper'
  );
});
