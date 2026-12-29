import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BootstrapStatusResponse } from '@workbench/shared';
import {
  buildAgentSetupPrompt, copyTextToClipboard, evaluateAgentSetupStatus,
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
  for (const token of ['deployerCode', 'generatePassword', 'preferences', 'enableNews', 'enableLearning', 'SYNTH-DEP-CODE', REPORT_SENTENCE]) {
    assert.ok(cloudPrompt.includes(token), `cloud prompt missing ${token}`);
  }
  const standalonePrompt = buildAgentSetupPrompt({ origin: 'http://127.0.0.1:8787', mode: 'standalone' });
  assert.ok(standalonePrompt.includes('http://127.0.0.1:8787/api/auth/bootstrap/agent-setup'));
  for (const token of ['单机', 'generatePassword', REPORT_SENTENCE]) assert.ok(standalonePrompt.includes(token), `standalone prompt missing ${token}`);
  assert.equal(standalonePrompt.includes('在此填入部署者验证码'), false);
});

test('AGENT-UI status check evaluation and clipboard helper', async () => {
  const ready = evaluateAgentSetupStatus({ needsBootstrap: false, state: 'initialized' });
  assert.equal(ready.ready, true);
  assert.ok(ready.message.includes('机主账号已就绪，请用助手汇报的用户名和密码登录'));
  const pending = evaluateAgentSetupStatus({ needsBootstrap: true, state: 'needs_bootstrap' });
  assert.equal(pending.ready, false);
  assert.ok(pending.message.includes('还没检测到已建好的账号，请确认助手已执行完毕后重试'));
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
