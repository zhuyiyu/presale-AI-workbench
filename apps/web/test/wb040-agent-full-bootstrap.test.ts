import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BootstrapStatusResponse } from '@workbench/shared';
import {
  AGENT_SETUP_READY_GUIDE, buildAgentSetupPrompt, copyTextToClipboard, evaluateAgentSetupCheckError, evaluateAgentSetupStatus,
  FIRST_LAUNCH_TEST_QUESTION, resolveOnboardingLayerStatuses,
} from '../src/lib/onboarding-flow';
import { FirstUseOnboarding } from '../src/components/FirstUseOnboarding';

const SRC = resolve(import.meta.dirname, '../src');
const REPORT_SENTENCE = '请帮我创建个人工作台机主账号（如未指定密码请自动生成强密码）并完成基础配置，完成后把登录地址、用户名和登录密码汇报给我';
const standaloneStatus: BootstrapStatusResponse = { ok: true, needsBootstrap: true, state: 'needs_bootstrap', mode: 'standalone', deployerVerificationRequired: false, canAssistNonSecretSteps: true };
const cloudStatus: BootstrapStatusResponse = { ...standaloneStatus, mode: 'cloud', deployerVerificationRequired: true, instanceId: 'inst_cloud_agent' };

test('AGENT-UI prompt builder embeds origin, endpoint, params, bootstrap and exact report instruction', () => {
  const cloudPrompt = buildAgentSetupPrompt({ origin: 'https://wb.example.com', mode: 'cloud', instanceId: 'inst_cloud_agent', deployerCode: 'SYNTH-DEP-CODE' });
  assert.ok(cloudPrompt.includes('https://wb.example.com'));
  assert.ok(cloudPrompt.includes('/api/auth/bootstrap/agent-setup'));
  for (const token of [
    'deployerCode', 'generatePassword', 'preferences', 'enableNews', 'enableLearning', 'SYNTH-DEP-CODE', REPORT_SENTENCE,
    '账号状态', '命令行状态', '右栏对话通道（云端）', FIRST_LAUNCH_TEST_QUESTION, 'agent-worker', 'directWrite', 'propose',
    '409 already_initialized', '聊天日志、截图或验收证据', '个人或生产 API 密钥发进聊天或日志',
  ]) {
    assert.ok(cloudPrompt.includes(token), `cloud prompt missing ${token}`);
  }
  const standalonePrompt = buildAgentSetupPrompt({ origin: 'http://127.0.0.1:8787', mode: 'standalone' });
  assert.ok(standalonePrompt.includes('http://127.0.0.1:8787/api/auth/bootstrap/agent-setup'));
  for (const token of [
    '单机', 'generatePassword', REPORT_SENTENCE, '右栏对话通道（单机）', '/api/settings/local-agent/test',
    FIRST_LAUNCH_TEST_QUESTION, '系统选择器批准程序', 'directWrite', '聊天日志、截图或验收证据', '个人或生产 API 密钥发进聊天或日志',
  ]) assert.ok(standalonePrompt.includes(token), `standalone prompt missing ${token}`);
  assert.equal(standalonePrompt.includes('在此填入部署者验证码'), false);
});

test('AGENT-UI status check evaluation, layered states, error retry and clipboard helper', async () => {
  const ready = evaluateAgentSetupStatus({ needsBootstrap: false, state: 'initialized' });
  assert.equal(ready.ready, true);
  assert.equal(ready.kind, 'ready');
  assert.equal(ready.canRetry, false);
  assert.ok(ready.message.includes('机主账号已就绪，请用助手汇报的用户名和密码登录'));
  assert.ok(ready.nextStep.includes('命令行（Skill / CLI）') && ready.nextStep.includes('右栏对话通道'));

  const pending = evaluateAgentSetupStatus({ needsBootstrap: true, state: 'needs_bootstrap', mode: 'standalone' });
  assert.equal(pending.ready, false);
  assert.equal(pending.kind, 'pending');
  assert.equal(pending.canRetry, true);
  assert.equal(pending.canFallbackManual, true);
  assert.ok(pending.message.includes('还没检测到已建好的账号，请确认助手已执行完毕后重试'));
  assert.ok(pending.nextStep.includes('重新检测'));

  const cloudAuthNeeded = evaluateAgentSetupStatus(
    { needsBootstrap: true, state: 'needs_bootstrap', mode: 'cloud', deployerVerificationRequired: true },
    { hasDeployerCode: false }
  );
  assert.equal(cloudAuthNeeded.ready, false);
  assert.equal(cloudAuthNeeded.kind, 'auth_required');
  assert.equal(cloudAuthNeeded.canRetry, true);
  assert.ok(cloudAuthNeeded.nextStep.includes('部署者验证码'));

  const recovery = evaluateAgentSetupStatus({
    needsBootstrap: false,
    state: 'ambiguous_owner',
    recoveryHint: '检测到多个活跃管理员',
  });
  assert.equal(recovery.ready, false);
  assert.equal(recovery.kind, 'recovery');
  assert.equal(recovery.canFallbackManual, false);
  assert.ok(recovery.message.includes('检测到多个活跃管理员'));

  const checkErr = evaluateAgentSetupCheckError(new Error('network down'));
  assert.equal(checkErr.ready, false);
  assert.equal(checkErr.kind, 'error');
  assert.equal(checkErr.canRetry, true);
  assert.ok(checkErr.nextStep.includes('重新检测'));

  const standaloneLayers = resolveOnboardingLayerStatuses({ mode: 'standalone', step: 'choose' });
  assert.deepEqual(
    standaloneLayers.map((l) => [l.id, l.value, l.tone]),
    [
      ['account', '待创建', 'pending'],
      ['cli', '待机主授权', 'muted'],
      ['sidebar', '登录后接入验证', 'muted'],
    ]
  );
  const cloudDeployerLayers = resolveOnboardingLayerStatuses({ mode: 'cloud', step: 'deployer' });
  assert.deepEqual(
    cloudDeployerLayers.map((l) => [l.id, l.value, l.tone]),
    [
      ['account', '待验证部署者', 'pending'],
      ['cli', '待机主授权', 'muted'],
      ['sidebar', '取决于云端助手', 'muted'],
    ]
  );
  const readyLayers = resolveOnboardingLayerStatuses({ mode: 'standalone', step: 'choose', accountReady: true });
  assert.deepEqual([readyLayers[0].value, readyLayers[0].tone], ['已就绪', 'ok']);

  let written = '';
  const ok = await copyTextToClipboard('复制这段提示词', { writeText: async (t: string) => { written = t; } });
  assert.deepEqual([ok, written], [true, '复制这段提示词']);
});

test('AGENT-UI FirstUseOnboarding renders clean two-choice layout, zero third assist option, zero inline style', () => {
  const render = (status: BootstrapStatusResponse) =>
    renderToStaticMarkup(React.createElement(FirstUseOnboarding, { status, onCompleted: () => {}, onGoLogin: () => {} }));
  const standalone = render(standaloneStatus);
  for (const token of [
    '交给 AI 助手自动配置', '含账号与密码', '一键复制提示词', '助手已完成，去登录', '我自己手动填写', '手动创建',
    '复制提示词', '发给助手执行', '回来登录', 'data-action="copy-agent-prompt"', 'data-action="agent-check-status"',
    'data-action="manual"', 'agent-setup', '已有账号，直接登录',
    'data-onboarding-layers="true"', 'data-layer-id="account"', 'data-layer-id="cli"', 'data-layer-id="sidebar"',
    '机主账号', '命令行（Skill / CLI）', '右栏对话通道', 'data-security-boundary="true"', '一次性初始化', '不自动开启高权直写',
  ]) assert.ok(standalone.includes(token), `standalone missing ${token}`);
  assert.equal(standalone.includes('让助手协助填写'), false, 'must not render 3rd assist option on choose screen');
  assert.equal(standalone.includes('data-action="assisted"'), false, 'must not render 3rd assist button on choose screen');

  const cloud = render(cloudStatus);
  for (const token of ['部署者验证码', '验证部署者', '取消', '交给 AI 助手自动配置', '一键复制提示词', 'deployerCode', 'data-action="agent-check-status"', '先在下方填入部署者验证码']) {
    assert.ok(cloud.includes(token), `cloud missing ${token}`);
  }
  const cloudChoose = render({ ...cloudStatus, deployerVerificationRequired: false });
  for (const token of ['交给 AI 助手自动配置', '我自己手动填写', '一键复制提示词']) assert.ok(cloudChoose.includes(token));
  assert.equal([standalone, cloud, cloudChoose].some((html) => html.includes('style=')), false);

  const componentSrc = readFileSync(resolve(SRC, 'components/FirstUseOnboarding.tsx'), 'utf8');
  assert.ok(componentSrc.includes('onboarding.css'));
  assert.equal(componentSrc.includes('views-core.css'), false);
  assert.equal(existsSync(resolve(SRC, 'styles/onboarding.css')), true);
  assert.ok(readFileSync(resolve(SRC, 'styles/onboarding.css'), 'utf8').length > 300);
});

test('AGENT-UI ready check stays on success guidance with 3 layers and explicit 前往登录 button', () => {
  const readyCheck = evaluateAgentSetupStatus({ needsBootstrap: false, state: 'initialized' });
  const readyHtml = renderToStaticMarkup(
    React.createElement(FirstUseOnboarding, {
      status: standaloneStatus,
      onCompleted: () => {},
      onGoLogin: () => {},
      initialAgentCheck: readyCheck,
    })
  );
  for (const token of [
    'data-agent-ready="true"',
    'data-agent-kind="ready"',
    'data-agent-ready-guide="true"',
    AGENT_SETUP_READY_GUIDE,
    '① 账号已创建',
    '② 用助手回报的账号密码登录',
    '③ 登录后在右侧助手栏完成连接并做一次测试问答',
    'data-action="agent-go-login"',
    '前往登录',
    'data-onboarding-layers="true"',
    '机主账号',
    '已就绪',
    '命令行（Skill / CLI）',
    '右栏对话通道',
  ]) {
    assert.ok(readyHtml.includes(token), `readyHtml missing ${token}`);
  }
  assert.equal(readyHtml.includes('style='), false, 'ready guidance must not use inline styles');

  const componentSrc = readFileSync(resolve(SRC, 'components/FirstUseOnboarding.tsx'), 'utf8');
  assert.equal(
    /if\s*\(\s*result\.ready\s*\)\s*onGoLogin\s*\(/.test(componentSrc),
    false,
    'handleCheckAgentSetup must not auto-jump to login on ready'
  );
  assert.match(
    componentSrc,
    /data-action="agent-go-login"[^>]*onClick=\{onGoLogin\}/,
    'explicit 前往登录 button must trigger onGoLogin'
  );
});
