import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  VOICE_UNCONFIGURED_NOTICE,
  WIDGET_AUTH_EXPIRED_NOTICE,
  WIDGET_FORBIDDEN_NOTICE,
  WIDGET_SAVE_FAILED_NOTICE,
  transitionVoiceUnconfiguredNotice,
} from '../src/lib/widget-voice-notice';
import {
  FollowupDraftRequestController,
  type FollowupDraftPayload,
} from '../src/lib/followup-draft-request';
import { apiFetch } from '../src/lib/api';
import {
  FOLLOWUP_DRAFT_CONTEXT_LABEL,
  FOLLOWUP_DRAFT_POLISH_AFTER_MS,
  FOLLOWUP_DRAFT_POLISH_LABEL,
  FollowupDraftFormBody,
  FollowupDraftSkeleton,
  getFollowupDraftStage,
} from '../src/components/FollowupDraftModal';
import { DEFAULT_VOICE_STATUS } from '../src/store/useWorkbenchStore';

test('V3.1 P2-1 WidgetView: unconfigured notice clears when voiceStatus becomes enabled', () => {
  let notice = '';
  notice = transitionVoiceUnconfiguredNotice(notice, {
    type: 'quick_voice_hotkey',
    voiceStatus: DEFAULT_VOICE_STATUS,
  });
  assert.equal(notice, VOICE_UNCONFIGURED_NOTICE);

  // Refresh while STT is still disabled keeps the voice-unconfigured notice.
  notice = transitionVoiceUnconfiguredNotice(notice, {
    type: 'voice_status',
    voiceStatus: { ...DEFAULT_VOICE_STATUS, configured: true, enabled: false },
  });
  assert.equal(notice, VOICE_UNCONFIGURED_NOTICE);

  // SSE / manual refresh flips enabled=true -> the stale notice disappears.
  notice = transitionVoiceUnconfiguredNotice(notice, {
    type: 'voice_status',
    voiceStatus: { ...DEFAULT_VOICE_STATUS, configured: true, enabled: true },
  });
  assert.equal(notice, '');
});

test('V3.1 P2-1 WidgetView: grey click, recording start, transcript success clear only the voice notice', () => {
  const enabled = { ...DEFAULT_VOICE_STATUS, configured: true, enabled: true };

  const fromGreyClick = transitionVoiceUnconfiguredNotice('', { type: 'gray_voice_click' });
  assert.equal(fromGreyClick, VOICE_UNCONFIGURED_NOTICE);

  // Starting a new recording clears the stale notice.
  assert.equal(
    transitionVoiceUnconfiguredNotice(fromGreyClick, { type: 'recording_start' }),
    ''
  );
  // Successful transcription clears the stale notice.
  assert.equal(
    transitionVoiceUnconfiguredNotice(fromGreyClick, { type: 'transcript_success' }),
    ''
  );
  // Hotkey fired while voice is already ready clears the stale notice instead of re-adding it.
  assert.equal(
    transitionVoiceUnconfiguredNotice(fromGreyClick, {
      type: 'quick_voice_hotkey',
      voiceStatus: enabled,
    }),
    ''
  );
  // Hotkey fired while unconfigured replaces a stale low-priority notice with the voice hint.
  assert.equal(
    transitionVoiceUnconfiguredNotice('已存入闪念', {
      type: 'quick_voice_hotkey',
      voiceStatus: DEFAULT_VOICE_STATUS,
    }),
    VOICE_UNCONFIGURED_NOTICE
  );

  // Unrelated notices (sync, save, capture saved) are never cleared by voice events.
  for (const event of [
    { type: 'voice_status' as const, voiceStatus: enabled },
    { type: 'recording_start' as const },
    { type: 'transcript_success' as const },
    { type: 'quick_voice_hotkey' as const, voiceStatus: enabled },
  ]) {
    assert.equal(transitionVoiceUnconfiguredNotice('已存入闪念', event), '已存入闪念');
    assert.equal(transitionVoiceUnconfiguredNotice('检测到云端更新，已自动刷新最新数据', event), '检测到云端更新，已自动刷新最新数据');
  }
});

test('V3.1 P2-1 WidgetView: unconfigured voice trigger never overwrites save failure / 401 / 403 error notices', () => {
  const enabled = { ...DEFAULT_VOICE_STATUS, configured: true, enabled: true };
  const protectedNotices = [
    WIDGET_SAVE_FAILED_NOTICE,
    WIDGET_AUTH_EXPIRED_NOTICE,
    WIDGET_FORBIDDEN_NOTICE,
    '保存失败，请重试',
    '登录已失效，请重新连接',
    '当前令牌无此写入权限，请在设置页更新密钥',
  ];

  for (const protectedNotice of protectedNotices) {
    // Pressing Alt+Shift+V or clicking the grey mic while unconfigured must preserve the error.
    assert.equal(
      transitionVoiceUnconfiguredNotice(protectedNotice, {
        type: 'quick_voice_hotkey',
        voiceStatus: DEFAULT_VOICE_STATUS,
      }),
      protectedNotice
    );
    assert.equal(
      transitionVoiceUnconfiguredNotice(protectedNotice, { type: 'gray_voice_click' }),
      protectedNotice
    );

    // Clearing events still must never clear a high-priority error notice.
    for (const event of [
      { type: 'voice_status' as const, voiceStatus: enabled },
      { type: 'recording_start' as const },
      { type: 'transcript_success' as const },
      { type: 'quick_voice_hotkey' as const, voiceStatus: enabled },
    ]) {
      assert.equal(transitionVoiceUnconfiguredNotice(protectedNotice, event), protectedNotice);
    }
  }
});

test('V3.1 P2-2 FollowupDraftModal: gentle progress stages advance with elapsed wait time', () => {
  assert.equal(FOLLOWUP_DRAFT_CONTEXT_LABEL, '正在梳理项目上下文与对接语气…');
  assert.equal(FOLLOWUP_DRAFT_POLISH_LABEL, '正在润色催办话术，通常需要 5–8 秒…');

  assert.deepEqual(getFollowupDraftStage(0), {
    key: 'context',
    label: FOLLOWUP_DRAFT_CONTEXT_LABEL,
  });
  assert.deepEqual(getFollowupDraftStage(FOLLOWUP_DRAFT_POLISH_AFTER_MS - 1), {
    key: 'context',
    label: FOLLOWUP_DRAFT_CONTEXT_LABEL,
  });
  assert.deepEqual(getFollowupDraftStage(FOLLOWUP_DRAFT_POLISH_AFTER_MS), {
    key: 'polish',
    label: FOLLOWUP_DRAFT_POLISH_LABEL,
  });
  assert.deepEqual(getFollowupDraftStage(6200), {
    key: 'polish',
    label: FOLLOWUP_DRAFT_POLISH_LABEL,
  });
  // Defensive clamping for NaN / negative elapsed timestamps.
  assert.equal(getFollowupDraftStage(Number.NaN).key, 'context');
  assert.equal(getFollowupDraftStage(-50).key, 'context');
});

test('V3.1 P2-2 FollowupDraftModal: loading skeleton renders 3 text bars + bottom placeholders with 0 inline styles', () => {
  const html = renderToStaticMarkup(React.createElement(FollowupDraftSkeleton));
  assert.ok(html.includes('fu-skeleton-card'));
  assert.equal((html.match(/fu-skeleton-line fu-line-/g) ?? []).length, 3);
  assert.ok(html.includes('fu-skeleton-mic'));
  assert.ok(!html.includes('style='));
});

test('V3.1 P2-2 FollowupDraftModal: form switches cleanly from loading skeleton to completed draft and actions', () => {
  const baseProps: React.ComponentProps<typeof FollowupDraftFormBody> = {
    loading: true,
    stage: getFollowupDraftStage(0),
    draft: '',
    source: 'template',
    submitting: false,
    snoozeWorkdays: 2,
    appendProjectNote: true,
    projectId: 'prj_demo',
    onDraftChange: () => {},
    onSnoozeWorkdaysChange: () => {},
    onAppendProjectNoteChange: () => {},
    onRegenerate: () => {},
    onClose: () => {},
    onCopyOnly: () => {},
    onCopyAndRecord: () => {},
  };

  const loadingHtml = renderToStaticMarkup(
    React.createElement(FollowupDraftFormBody, baseProps)
  );
  assert.ok(loadingHtml.includes('aria-busy="true"'));
  assert.ok(loadingHtml.includes('data-testid="followup-draft-skeleton"'));
  assert.equal((loadingHtml.match(/fu-skeleton-line fu-line-/g) ?? []).length, 3);
  assert.ok(loadingHtml.includes('data-testid="followup-actions-skeleton"'));
  assert.equal((loadingHtml.match(/fu-skeleton-btn-(sm|primary)/g) ?? []).length, 2);
  assert.ok(loadingHtml.includes('正在梳理项目上下文与对接语气…'));
  assert.ok(loadingHtml.includes('重新生成'));
  assert.ok(loadingHtml.includes('取消'));
  assert.ok(!loadingHtml.includes('<textarea'));
  assert.ok(!loadingHtml.includes('仅复制话术'));
  assert.ok(!loadingHtml.includes('已复制并记一次催办'));
  assert.ok(!loadingHtml.includes('style='));

  const draftText = '李经理您好，想确认一下三控配置报价的最新进展，今天下班前方便给个准信吗？';
  const loadedHtml = renderToStaticMarkup(
    React.createElement(FollowupDraftFormBody, {
      ...baseProps,
      loading: false,
      stage: getFollowupDraftStage(5000),
      draft: draftText,
      source: 'ai',
    })
  );
  assert.ok(loadedHtml.includes('aria-busy="false"'));
  assert.ok(!loadedHtml.includes('followup-draft-skeleton'));
  assert.ok(!loadedHtml.includes('followup-actions-skeleton'));
  assert.ok(!loadedHtml.includes('正在梳理项目上下文与对接语气…'));
  assert.ok(loadedHtml.includes('data-testid="followup-draft-content"'));
  assert.ok(loadedHtml.includes('<textarea'));
  assert.ok(loadedHtml.includes(draftText));
  assert.ok(loadedHtml.includes('已结合项目背景生成'));
  assert.ok(loadedHtml.includes('仅复制话术'));
  assert.ok(loadedHtml.includes('已复制并记一次催办'));
  assert.ok(!loadedHtml.includes('disabled=""'));
  assert.ok(!loadedHtml.includes('style='));

  const templateHtml = renderToStaticMarkup(
    React.createElement(FollowupDraftFormBody, {
      ...baseProps,
      loading: false,
      draft: '模板话术',
      source: 'template',
    })
  );
  assert.ok(templateHtml.includes('已按对接人角色生成模板'));
  assert.ok(!templateHtml.includes('style='));
});

test('V3.1 P2-2 FollowupDraftModal: empty initial draft disables copy & record until content or regenerate succeeds', () => {
  const props: React.ComponentProps<typeof FollowupDraftFormBody> = {
    loading: false,
    stage: getFollowupDraftStage(5000),
    draft: '',
    source: 'template',
    submitting: false,
    snoozeWorkdays: 2,
    appendProjectNote: true,
    projectId: 'prj_demo',
    onDraftChange: () => {},
    onSnoozeWorkdaysChange: () => {},
    onAppendProjectNoteChange: () => {},
    onRegenerate: () => {},
    onClose: () => {},
    onCopyOnly: () => {},
    onCopyAndRecord: () => {},
  };
  const buttonTag = (html: string, text: string): string => {
    const tags = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    return tags.find((tag) => tag.includes(text)) ?? '';
  };

  // Initial load failed -> draft is empty -> both actions are disabled.
  const emptyHtml = renderToStaticMarkup(React.createElement(FollowupDraftFormBody, props));
  assert.ok(buttonTag(emptyHtml, '仅复制话术').includes('disabled=""'));
  assert.ok(buttonTag(emptyHtml, '已复制并记一次催办').includes('disabled=""'));

  // Whitespace-only draft is still empty.
  const blankHtml = renderToStaticMarkup(
    React.createElement(FollowupDraftFormBody, { ...props, draft: '   \n  ' })
  );
  assert.ok(buttonTag(blankHtml, '仅复制话术').includes('disabled=""'));
  assert.ok(buttonTag(blankHtml, '已复制并记一次催办').includes('disabled=""'));

  // User types content OR regenerate succeeds with a non-empty draft -> both actions recover.
  const filledHtml = renderToStaticMarkup(
    React.createElement(FollowupDraftFormBody, {
      ...props,
      draft: '客户信息科王工您好，想确认一下 POC 测试验收进展，今天下班前方便给个准信吗？',
      source: 'ai',
    })
  );
  assert.ok(!buttonTag(filledHtml, '仅复制话术').includes('disabled=""'));
  assert.ok(!buttonTag(filledHtml, '已复制并记一次催办').includes('disabled=""'));

  // While submitting, both actions are disabled again.
  const submittingHtml = renderToStaticMarkup(
    React.createElement(FollowupDraftFormBody, {
      ...props,
      draft: '客户信息科王工您好，想确认一下最新进展。',
      submitting: true,
    })
  );
  assert.ok(buttonTag(submittingHtml, '仅复制话术').includes('disabled=""'));
  const submittingRecord =
    (submittingHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []).find((tag) =>
      tag.includes('btn-primary')
    ) ?? '';
  assert.ok(submittingRecord.includes('disabled=""'));
  assert.ok(submittingRecord.includes('提交中…'));

  // Loading state still shows skeleton placeholders instead of action buttons.
  const loadingHtml = renderToStaticMarkup(
    React.createElement(FollowupDraftFormBody, { ...props, loading: true, draft: '' })
  );
  assert.ok(loadingHtml.includes('followup-actions-skeleton'));
  assert.equal(buttonTag(loadingHtml, '仅复制话术'), '');
  assert.equal(buttonTag(loadingHtml, '已复制并记一次催办'), '');
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test('V3.1 P2-2 FollowupDraftModal: close/unmount aborts in-flight draft and blocks late success or failure callbacks', async () => {
  const controller = new FollowupDraftRequestController();

  const lateSuccess = createDeferred<FollowupDraftPayload>();
  const successEvents: string[] = [];
  let firstSignal: AbortSignal | undefined;
  const firstLoad = controller.load({
    taskId: 'tsk_close',
    fetchDraft: (_taskId, signal) => {
      firstSignal = signal;
      return lateSuccess.promise;
    },
    onLoadingChange: (loading) => successEvents.push(`loading:${loading}`),
    onSuccess: () => successEvents.push('success'),
    onError: () => successEvents.push('error'),
  });
  assert.ok(firstSignal);
  assert.equal(firstSignal.aborted, false);
  assert.deepEqual(successEvents, ['loading:true']);

  // Simulate closing/unmounting the modal while the draft request is still pending.
  controller.invalidate();
  assert.equal(firstSignal.aborted, true);
  lateSuccess.resolve({ ok: true, draft: '卸载后迟到的草稿', source: 'ai' });
  await firstLoad;
  await flushMicrotasks();
  assert.deepEqual(successEvents, ['loading:true']);

  const lateFailure = createDeferred<FollowupDraftPayload>();
  const failureEvents: string[] = [];
  let secondSignal: AbortSignal | undefined;
  const secondLoad = controller.load({
    taskId: 'tsk_close_again',
    fetchDraft: (_taskId, signal) => {
      secondSignal = signal;
      return lateFailure.promise;
    },
    onLoadingChange: (loading) => failureEvents.push(`loading:${loading}`),
    onSuccess: () => failureEvents.push('success'),
    onError: () => failureEvents.push('error'),
  });
  controller.invalidate();
  assert.equal(secondSignal?.aborted, true);
  lateFailure.reject(new Error('卸载后迟到的失败'));
  await secondLoad;
  await flushMicrotasks();
  // No error callback -> no error toast, no loading=false state update after close.
  assert.deepEqual(failureEvents, ['loading:true']);
});

test('V3.1 P2-2 FollowupDraftModal: consecutive requests resolve out of order without older response overriding newest draft', async () => {
  const controller = new FollowupDraftRequestController();
  const first = createDeferred<FollowupDraftPayload>();
  const second = createDeferred<FollowupDraftPayload>();
  const signals: AbortSignal[] = [];
  const events: string[] = [];
  let draft = '';

  const firstLoad = controller.load({
    taskId: 'tsk_race',
    fetchDraft: (_taskId, signal) => {
      signals.push(signal);
      return first.promise;
    },
    onLoadingChange: (loading) => events.push(`loading:${loading}`),
    onSuccess: (payload) => {
      draft = payload.draft;
      events.push(`success:${payload.draft}`);
    },
    onError: () => events.push('error'),
  });

  const secondLoad = controller.load({
    taskId: 'tsk_race',
    fetchDraft: (_taskId, signal) => {
      signals.push(signal);
      return second.promise;
    },
    onLoadingChange: (loading) => events.push(`loading:${loading}`),
    onSuccess: (payload) => {
      draft = payload.draft;
      events.push(`success:${payload.draft}`);
    },
    onError: () => events.push('error'),
  });

  assert.equal(signals.length, 2);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[1]?.aborted, false);

  // First request resolves late (after second started): must be ignored, including loading=false.
  first.resolve({ ok: true, draft: '旧草稿', source: 'template' });
  await firstLoad;
  assert.equal(draft, '');
  assert.ok(!events.includes('success:旧草稿'));
  assert.ok(!events.includes('error'));
  assert.deepEqual(events, ['loading:true', 'loading:true']);

  // Newest request resolves with the winning draft and only then clears loading.
  second.resolve({ ok: true, draft: '新草稿', source: 'ai' });
  await secondLoad;
  assert.equal(draft, '新草稿');
  assert.deepEqual(events, ['loading:true', 'loading:true', 'success:新草稿', 'loading:false']);

  // Also: an older request failing late must not raise an error after a newer request succeeded.
  const staleFailure = createDeferred<FollowupDraftPayload>();
  const latest = createDeferred<FollowupDraftPayload>();
  const lateEvents: string[] = [];
  const staleLoad = controller.load({
    taskId: 'tsk_race_2',
    fetchDraft: () => staleFailure.promise,
    onLoadingChange: (loading) => lateEvents.push(`loading:${loading}`),
    onSuccess: () => lateEvents.push('success'),
    onError: () => lateEvents.push('error'),
  });
  const latestLoad = controller.load({
    taskId: 'tsk_race_2',
    fetchDraft: () => latest.promise,
    onLoadingChange: (loading) => lateEvents.push(`loading:${loading}`),
    onSuccess: (payload) => lateEvents.push(`success:${payload.draft}`),
    onError: () => lateEvents.push('error'),
  });
  latest.resolve({ ok: true, draft: '最新草稿', source: 'template' });
  await latestLoad;
  staleFailure.reject(new Error('旧请求失败'));
  await staleLoad;
  await flushMicrotasks();
  assert.ok(!lateEvents.includes('error'));
  assert.equal(lateEvents[lateEvents.length - 1], 'loading:false');
  assert.ok(lateEvents.includes('success:最新草稿'));
});

test('V3.1 P2-2 FollowupDraftModal: apiFetch forwards AbortSignal to underlying fetch', async () => {
  const originalFetch = globalThis.fetch;
  const abortController = new AbortController();
  let receivedSignal: AbortSignal | null | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    receivedSignal = init?.signal;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const result = await apiFetch<{ ok: boolean }>('/api/followups/tsk_signal/draft', {
      method: 'POST',
      body: {},
      signal: abortController.signal,
    });
    assert.deepEqual(result, { ok: true });
    assert.equal(receivedSignal, abortController.signal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
