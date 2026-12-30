import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ASSISTANT_TEST_QUESTION,
  DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
  resolveAssistantConnectionPresentation,
} from '../src/lib/assistant-connection';

const SETTINGS_VIEW_PATH = fileURLToPath(new URL('../src/views/SettingsView.tsx', import.meta.url));
const ASSISTANT_PANEL_PATH = fileURLToPath(new URL('../src/components/AssistantPanel.tsx', import.meta.url));

test('resolveAssistantConnectionPresentation distinguishes standalone unconfigured, unverified, and online states', () => {
  const unconfigured = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
      localCliAllowed: true,
    },
    hasExternalTokens: false,
  });

  assert.equal(unconfigured.statusKind, 'offline');
  assert.equal(unconfigured.headerStatusText, '未连接');
  assert.equal(unconfigured.dotClass, '');
  assert.equal(unconfigured.card?.primaryAction?.kind, 'goto_local_agent');
  assert.equal(unconfigured.card?.primaryAction?.label, '前往配置本机 Agent');
  assert.equal(unconfigured.card?.secondaryAction?.kind, 'recheck');
  assert.deepEqual(
    unconfigured.card?.layers.map((item) => [item.label, item.value]),
    [
      ['机主账号', '已就绪'],
      ['Skill / CLI 通道', '未配置'],
      ['右侧对话通道', '未连接'],
    ],
  );

  const unverified = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      source: 'local',
      configured: true,
      online: false,
      localVerified: false,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
      localCliAllowed: true,
    },
    hasExternalTokens: false,
  });

  assert.equal(unverified.statusKind, 'unverified');
  assert.equal(unverified.headerStatusText, '待验证');
  assert.equal(unverified.dotClass, 'is-pending');
  assert.equal(unverified.card?.primaryAction?.kind, 'verify_local');
  assert.equal(unverified.card?.secondaryAction?.kind, 'goto_local_agent');
  assert.equal(unverified.card?.layers[2]?.value, '待验证');

  const online = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      source: 'local',
      configured: true,
      online: true,
      localVerified: true,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
      localCliAllowed: true,
    },
    hasExternalTokens: false,
  });

  assert.equal(online.statusKind, 'online');
  assert.equal(online.headerStatusText, '已连接');
  assert.equal(online.dotClass, 'is-online');
  assert.equal(online.card, null);
});

test('resolveAssistantConnectionPresentation keeps cloud/cloud-thin off local-agent dead-end and separates Skill/CLI from right-sidebar chat', () => {
  const cloudWithPat = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      source: 'none',
      configured: false,
      online: false,
      localVerified: false,
      deploymentMode: 'cloud-relay',
      localBridgeAllowed: false,
      localCliAllowed: false,
    },
    hasExternalTokens: true,
  });

  assert.equal(cloudWithPat.statusKind, 'offline');
  assert.equal(cloudWithPat.headerStatusText, '未连接');
  assert.notEqual(cloudWithPat.card?.primaryAction?.kind, 'goto_local_agent');
  assert.notEqual(cloudWithPat.card?.secondaryAction?.kind, 'goto_local_agent');
  assert.equal(cloudWithPat.card?.primaryAction?.kind, 'recheck');
  assert.equal(cloudWithPat.card?.secondaryAction?.kind, 'goto_external_agent');
  assert.deepEqual(
    cloudWithPat.card?.layers.map((item) => [item.label, item.value]),
    [
      ['机主账号', '已就绪'],
      ['Skill / CLI 通道', '已启用密钥'],
      ['右侧对话通道', '未连接'],
    ],
  );
  assert.match(cloudWithPat.card?.note ?? '', /不代表右侧实时对话已连通/);

  const disabled = resolveAssistantConnectionPresentation({
    chatEnabled: false,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      online: true,
    },
    hasExternalTokens: true,
  });
  assert.equal(disabled.statusKind, 'disabled');
  assert.equal(disabled.headerStatusText, '已关闭');
  assert.equal(disabled.card, null);
  assert.ok(ASSISTANT_TEST_QUESTION.length > 0);
});

test('SettingsView saves draft before testing local agent, refreshes AI status, and has zero inline styles', () => {
  const settingsSrc = readFileSync(SETTINGS_VIEW_PATH, 'utf8');
  const panelSrc = readFileSync(ASSISTANT_PANEL_PATH, 'utf8');

  assert.equal(settingsSrc.includes('style={{'), false, 'SettingsView must not use inline styles');
  assert.equal(panelSrc.includes('style={{'), false, 'AssistantPanel must not use inline styles');

  const testFnStart = settingsSrc.indexOf('const handleTestLocalAgent = async () =>');
  assert.ok(testFnStart > -1, 'handleTestLocalAgent should exist');
  const testFnSlice = settingsSrc.slice(testFnStart, testFnStart + 3200);

  const saveIdx = testFnSlice.indexOf('await saveLocalAgentConfig(');
  const testCallIdx = testFnSlice.indexOf("'/api/settings/local-agent/test'");
  const refreshIdx = testFnSlice.indexOf('await refreshAi({ preserveOnError: true })');

  assert.ok(saveIdx > -1, 'handleTestLocalAgent should save draft when dirty');
  assert.ok(testCallIdx > -1, 'handleTestLocalAgent should call local-agent/test');
  assert.ok(saveIdx < testCallIdx, 'saveLocalAgentConfig must run BEFORE local-agent/test so verifiedByUser is preserved');
  assert.ok(refreshIdx > testCallIdx, 'refreshAi must run AFTER local-agent/test succeeds');
  assert.ok(settingsSrc.includes('data-open-assistant-test-chat="true"'), 'SettingsView should offer right-sidebar test chat CTA');
  assert.ok(settingsSrc.includes('data-local-bridge-allowed="false"'), 'SettingsView should show cloud explanation when local bridge is disallowed');
});
