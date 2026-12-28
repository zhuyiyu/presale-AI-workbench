import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  insertTextAtCursor,
  mapVoiceErrorToFriendlyMessage,
} from '../src/hooks/useVoiceInput';
import { VoiceInputRow, VoiceTextarea, VoiceTrigger } from '../src/components/VoiceInput';
import { DEFAULT_VOICE_STATUS } from '../src/store/useWorkbenchStore';

const WEB_SRC_DIR = resolve(import.meta.dirname, '../src');

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

test('V3.1 W5 Web: insertTextAtCursor inserts cleanly without overwriting surrounding content', () => {
  const mid = insertTextAtCursor('明天跟张工开会', '下午三点', 2, 2);
  assert.equal(mid.nextValue, '明天下午三点跟张工开会');
  assert.equal(mid.nextCaret, 6);

  const rep = insertTextAtCursor('评审旧方案清单', '新方案', 2, 5);
  assert.equal(rep.nextValue, '评审新方案清单');
  assert.equal(rep.nextCaret, 5);

  const en = insertTextAtCursor('check API', 'status', 9, 9);
  assert.equal(en.nextValue, 'check API status');
  assert.equal(en.nextCaret, 16);

  const empty = insertTextAtCursor('原文', '   ', 1, 1);
  assert.equal(empty.nextValue, '原文');
});

test('V3.1 W5 Web: mapVoiceErrorToFriendlyMessage provides human-readable Windows/browser mic guidance', () => {
  const denied = new Error('Permission denied');
  denied.name = 'NotAllowedError';
  const msg = mapVoiceErrorToFriendlyMessage(denied);
  assert.ok(msg.includes('Windows 设置'));
  assert.ok(msg.includes('麦克风'));

  const net = mapVoiceErrorToFriendlyMessage(new Error('Failed to fetch'));
  assert.ok(net.includes('已保留录音'));
});

test('V3.1 W5 Web: VoiceTrigger/VoiceTextarea/VoiceInputRow obey BYOK grey gate and emit zero inline styles', () => {
  const unconfiguredHtml = renderToStaticMarkup(
    React.createElement(VoiceTrigger, {
      voiceStatus: DEFAULT_VOICE_STATUS,
      onTranscript: () => {},
    })
  );
  assert.ok(unconfiguredHtml.includes('is-unconfigured'));
  assert.ok(unconfiguredHtml.includes('aria-disabled="true"'));
  assert.ok(!unconfiguredHtml.includes('style='));

  const enabledHtml = renderToStaticMarkup(
    React.createElement(VoiceTrigger, {
      voiceStatus: {
        ...DEFAULT_VOICE_STATUS,
        configured: true,
        enabled: true,
        baseUrl: 'https://stt.example.com/v1',
        hasApiKey: true,
        apiKeyMask: 'sk-••••1234',
      },
      onTranscript: () => {},
    })
  );
  assert.ok(enabledHtml.includes('is-idle'));
  assert.ok(enabledHtml.includes('aria-disabled="false"'));
  assert.ok(!enabledHtml.includes('style='));

  const taHtml = renderToStaticMarkup(
    React.createElement(VoiceTextarea, {
      value: 'hello',
      onChange: () => {},
      voiceStatus: DEFAULT_VOICE_STATUS,
    })
  );
  assert.ok(taHtml.includes('voice-textarea-wrap'));
  assert.ok(!taHtml.includes('style='));

  const rowHtml = renderToStaticMarkup(
    React.createElement(VoiceInputRow, {
      value: 'quick',
      onChange: () => {},
      voiceStatus: DEFAULT_VOICE_STATUS,
    })
  );
  assert.ok(rowHtml.includes('voice-input-row'));
  assert.ok(!rowHtml.includes('style='));
});

test('V3.1 W5 Web Redlines: 0 inline style=, 0 Hermes in UI, .ios-switch relative intact, forbidden voice mounts clean', () => {
  const tsxFiles = walkFiles(WEB_SRC_DIR, ['.ts', '.tsx']);
  const styleHits: string[] = [];
  const hermesHits: string[] = [];
  for (const file of tsxFiles) {
    const txt = readFileSync(file, 'utf8');
    if (/\bstyle\s*=/.test(txt)) {
      styleHits.push(file);
    }
    if (/\bhermes\b/i.test(txt)) {
      hermesHits.push(file);
    }
  }
  assert.deepEqual(styleHits, [], `Inline style= found in web src: ${styleHits.join(', ')}`);
  assert.deepEqual(hermesHits, [], `Hermes found in web src: ${hermesHits.join(', ')}`);

  // Iron Rule 25: .ios-switch must remain position: relative
  const primitivesCss = readFileSync(join(WEB_SRC_DIR, 'styles/primitives.css'), 'utf8');
  assert.match(primitivesCss, /\.ios-switch\s*\{[^}]*position:\s*relative\s*;/s);

  // Forbidden voice mounts: LoginView must NOT import or render Voice components
  const loginView = readFileSync(join(WEB_SRC_DIR, 'views/LoginView.tsx'), 'utf8');
  assert.ok(!loginView.includes('VoiceTrigger') && !loginView.includes('VoiceTextarea') && !loginView.includes('VoiceInputRow'));

  // WidgetView: voice input must never have data-tauri-drag-region
  const widgetView = readFileSync(join(WEB_SRC_DIR, 'views/WidgetView.tsx'), 'utf8');
  assert.ok(!/VoiceInputRow[^>]*data-tauri-drag-region/.test(widgetView));
});
