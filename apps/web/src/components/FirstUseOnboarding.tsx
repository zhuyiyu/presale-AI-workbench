import React, { useRef, useState } from 'react';
import type { BootstrapStatusResponse } from '@workbench/shared';
import { BrandLogoIcon } from './Icons';
import {
  AGENT_SETUP_READY_GUIDE, applyAssistPreview, applyDeployerVerified, buildAgentSetupPrompt, buildAssistPreviewPayload, buildOwnerPayload,
  cancelAssistToChoose, cancelBootstrapTicket, confirmAssistToPassword, copyTextToClipboard, createOnboardingFlowState,
  createSingleFlightGuard, evaluateAgentSetupCheckError, evaluateAgentSetupStatus, fetchBootstrapStatus, formatBootstrapError, isAlreadyInitializedError,
  previewAssistBootstrap, resetOnboardingToStart, resolveBootstrapEntry, resolveOnboardingLayerStatuses, startAssistFromChoose, startManualFromChoose,
  submitBootstrapOwner, switchAssistToManual, updateAssistDraft, validateAssistDraft, validateOwnerForm, verifyDeployerCode,
  type AgentSetupCheckResult, type OnboardingFlowState, type OwnerFormValues,
} from '../lib/onboarding-flow';

// Stylesheet loaded via dynamic import('../styles/onboarding.css'): bundled by Vite in browser builds
// and safely skipped in Node tsx unit tests that have no CSS loader registered.
// @ts-expect-error CSS modules are bundled by Vite without ambient type declarations
void import('../styles/onboarding.css').catch(() => undefined);

export interface FirstUseOnboardingProps {
  status: BootstrapStatusResponse;
  onCompleted: (result: { csrfToken?: string }) => Promise<void> | void;
  onGoLogin: () => void;
  initialAgentCheck?: AgentSetupCheckResult | null;
}

export function FirstUseOnboarding({ status, onCompleted, onGoLogin, initialAgentCheck = null }: FirstUseOnboardingProps) {
  const entry = resolveBootstrapEntry(status);
  const [flow, setFlow] = useState<OnboardingFlowState>(() => createOnboardingFlowState(status));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [alreadyInitialized, setAlreadyInitialized] = useState(false);
  const [completedMask, setCompletedMask] = useState('');
  const [copied, setCopied] = useState(false);
  const [agentCheck, setAgentCheck] = useState<AgentSetupCheckResult | null>(initialAgentCheck);
  const guardRef = useRef(createSingleFlightGuard());
  const pendingCsrfRef = useRef<string | undefined>(undefined);
  const setManual = (patch: Partial<OwnerFormValues>) => setFlow((prev) => ({ ...prev, manual: { ...prev.manual, ...patch } }));
  const setAssist = (patch: Partial<OnboardingFlowState['assist']>) => setFlow((prev) => updateAssistDraft(prev, patch));

  const runGuarded = async (fn: () => Promise<void>) => {
    const guard = guardRef.current;
    if (!guard.tryStart()) return;
    setBusy(true); setError('');
    try { await fn(); } catch (err) {
      if (isAlreadyInitializedError(err)) { setAlreadyInitialized(true); setError(''); } else setError(formatBootstrapError(err));
    } finally { guard.finish(); setBusy(false); }
  };
  const cancelOnServer = async () => {
    if (flow.mode !== 'cloud') return;
    try { await cancelBootstrapTicket(flow.bootstrapTicket); } catch { /* best effort */ }
  };
  const handleCancelToStart = async () => { setError(''); setAlreadyInitialized(false); await cancelOnServer(); setFlow((prev) => resetOnboardingToStart(prev)); };
  const handleCancelAndLogin = async () => { setError(''); await cancelOnServer(); onGoLogin(); };
  const handleVerifyDeployer = () => void runGuarded(async () => {
    const code = flow.deployerCode.trim();
    if (!code) { setError('请输入部署者验证码'); return; }
    const result = await verifyDeployerCode(code, flow.instanceId);
    setFlow((prev) => applyDeployerVerified(prev, result));
  });
  const handlePreviewAssist = () => void runGuarded(async () => {
    const check = validateAssistDraft(flow.assist);
    if (!check.ok) { setError(check.error); return; }
    const reqSeq = flow.assistDraftSeq;
    const result = await previewAssistBootstrap(buildAssistPreviewPayload({ mode: flow.mode, draft: flow.assist, bootstrapTicket: flow.bootstrapTicket, instanceId: flow.instanceId }));
    setFlow((prev) => applyAssistPreview(prev, result.draft, reqSeq));
  });
  const handleCreateOwner = (assisted: boolean) => void runGuarded(async () => {
    const check = validateOwnerForm(flow.manual, flow.mode);
    if (!check.ok) { setError(check.error); return; }
    const result = await submitBootstrapOwner(buildOwnerPayload({ mode: flow.mode, form: flow.manual, via: assisted ? 'assisted' : 'manual', bootstrapTicket: flow.bootstrapTicket, instanceId: flow.instanceId }));
    if (assisted) {
      pendingCsrfRef.current = result.csrfToken;
      setCompletedMask(result.assistSummary?.maskedUsername || '***');
      setFlow((prev) => ({ ...prev, step: 'done' }));
      return;
    }
    await onCompleted({ csrfToken: result.csrfToken });
  });

  const agentPrompt = buildAgentSetupPrompt({ mode: flow.mode, instanceId: flow.instanceId, deployerCode: flow.deployerCode });
  const onboardingLayers = resolveOnboardingLayerStatuses({
    mode: flow.mode,
    step: flow.step,
    accountReady: agentCheck?.ready === true,
  });
  const handleCopyAgentPrompt = async () => {
    setError('');
    const ok = await copyTextToClipboard(agentPrompt);
    setCopied(ok);
    setAgentCheck(ok
      ? {
          ready: false,
          kind: 'pending',
          message: '提示词已复制到剪贴板，请粘贴发给你的 AI 助手执行。',
          nextStep: flow.mode === 'cloud' && flow.step === 'deployer' && !flow.deployerCode.trim()
            ? '云端首次建号需机主授权：请先在下方填入部署者验证码再发给助手，完成后点击「助手已完成，去登录」。'
            : '若助手支持自动调用，完成后会汇报账号与密码；不支持或需机主授权时，可按提示继续或改用下方手动创建。',
          canRetry: false,
          canFallbackManual: flow.step === 'choose',
        }
      : {
          ready: false,
          kind: 'pending',
          message: '当前环境未开放自动复制，请手动全选下方提示词复制给你的 AI 助手。',
          nextStep: '复制发给助手执行后，回来点击「助手已完成，去登录」；也可直接改用下方手动创建。',
          canRetry: false,
          canFallbackManual: flow.step === 'choose',
        });
  };
  const handleCheckAgentSetup = () => void runGuarded(async () => {
    try {
      const latest = await fetchBootstrapStatus();
      const result = evaluateAgentSetupStatus(latest, { hasDeployerCode: Boolean(flow.deployerCode.trim() || flow.bootstrapTicket) });
      setAgentCheck(result);
    } catch (err) {
      setAgentCheck(evaluateAgentSetupCheckError(err));
    }
  });
  const agentReady = agentCheck?.ready === true;
  const agentSetupCard = (
    <section className="onboarding-agent-hero" aria-labelledby="agent-setup-title">
      <div className="onboarding-hero-top">
        <div className="onboarding-hero-head">
          <span className="onboarding-badge">推荐</span>
          <h2 id="agent-setup-title" className="onboarding-section-title">交给 AI 助手自动配置</h2>
          <span className="onboarding-tag">含账号与密码</span>
        </div>
        <p className="onboarding-muted">复制发给你的助手完成首次建号；能自动联调时继续验证右栏真实问答，需机主授权或后台不支持时按提示分步处理。</p>
      </div>
      <ol className="onboarding-steps" aria-label="配置步骤">
        <li className={`onboarding-step${!copied && !agentReady ? ' is-active' : ''}`}><span className="onboarding-step-num">1</span>复制提示词</li>
        <li className={`onboarding-step${copied && !agentReady ? ' is-active' : ''}`}><span className="onboarding-step-num">2</span>发给助手执行</li>
        <li className={`onboarding-step${agentReady ? ' is-active' : ''}`}><span className="onboarding-step-num">3</span>回来登录并按需联调</li>
      </ol>
      <ul className="onboarding-layers" aria-label="三层状态区分" data-onboarding-layers="true">
        {onboardingLayers.map((layer) => (
          <li key={layer.id} className="onboarding-layer" data-layer-id={layer.id}>
            <div className="onboarding-layer-head">
              <span className="onboarding-layer-label">{layer.label}</span>
              <span className={`onboarding-layer-val is-${layer.tone}`}>
                <span className="onboarding-layer-dot" aria-hidden="true" />
                {layer.value}
              </span>
            </div>
            <p className="onboarding-layer-detail">{layer.detail}</p>
          </li>
        ))}
      </ul>
      {flow.mode === 'cloud' && flow.step === 'deployer' ? (
        <p className="onboarding-cloud-tip">先在下方填入部署者验证码，提示词会自动带上。</p>
      ) : null}
      <div className="onboarding-prompt-shell">
        <div className="onboarding-prompt-bar">
          <div className="onboarding-prompt-title-row">
            <span className="onboarding-prompt-dot" aria-hidden="true" />
            <span className="onboarding-prompt-label">给 AI 助手的提示词</span>
            <span className="onboarding-prompt-hint">{copied ? '已复制' : '可滚动查看'}</span>
          </div>
          <code className="onboarding-prompt-endpoint">POST /api/auth/bootstrap/agent-setup</code>
        </div>
        <div className="onboarding-prompt-body">
          <pre className="onboarding-prompt" data-testid="agent-prompt">{agentPrompt}</pre>
        </div>
      </div>
      <p className="onboarding-boundary" data-security-boundary="true">
        安全边界：一次性初始化，已有账号不可覆盖；密钥与密码不进聊天日志或证据，默认不自动开启高权直写。
      </p>
      <div className="onboarding-btn-row">
        <button type="button" className={`login-btn onboarding-btn-accent${copied ? ' is-copied' : ''}`} data-action="copy-agent-prompt" onClick={() => void handleCopyAgentPrompt()}>
          {copied ? '已复制，去发给助手' : '一键复制提示词'}
        </button>
        <button type="button" className="btn onboarding-btn-outline" data-action="agent-check-status" disabled={busy} onClick={handleCheckAgentSetup}>
          {busy ? '正在检查…' : '助手已完成，去登录'}
        </button>
      </div>
      {agentCheck ? (
        <div className={`onboarding-feedback ${agentCheck.ready ? 'is-ok' : agentCheck.kind === 'error' ? 'is-error' : 'is-wait'}`} role="status" data-agent-ready={agentCheck.ready ? 'true' : 'false'} data-agent-kind={agentCheck.kind}>
          <p className="onboarding-feedback-title">{agentCheck.message}</p>
          {agentCheck.ready ? (
            <p className="onboarding-ready-flow" data-agent-ready-guide="true">{AGENT_SETUP_READY_GUIDE}</p>
          ) : null}
          {agentCheck.nextStep ? <p className="onboarding-feedback-next">{agentCheck.nextStep}</p> : null}
          {agentCheck.ready ? (
            <div className="onboarding-feedback-actions">
              <button type="button" className="login-btn onboarding-btn-accent onboarding-btn-go-login" data-action="agent-go-login" disabled={busy} onClick={onGoLogin}>
                前往登录
              </button>
            </div>
          ) : (agentCheck.canRetry || (agentCheck.canFallbackManual && flow.step === 'choose')) ? (
            <div className="onboarding-feedback-actions">
              {agentCheck.canRetry ? (
                <button type="button" className="btn btn-sm onboarding-btn-retry" data-action="agent-retry-check" disabled={busy} onClick={handleCheckAgentSetup}>
                  {busy ? '正在检测…' : '重新检测'}
                </button>
              ) : null}
              {agentCheck.canFallbackManual && flow.step === 'choose' ? (
                <button type="button" className="btn btn-sm btn-ghost" data-action="agent-fallback-manual" disabled={busy} onClick={() => { setError(''); setFlow((prev) => startManualFromChoose(prev)); }}>
                  改由我手动填写
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );

  const wrap = (content: React.ReactNode) => (
    <main className="login-shell onboarding-shell">
      <section className="login-card onboarding-card-shell" aria-labelledby="onboarding-title">
        <header className="login-brand-row onboarding-brand-header">
          <div className="onboarding-brand-left">
            <span className="brand-mark" aria-hidden="true"><BrandLogoIcon /></span>
            <div>
              <h1 id="onboarding-title" className="login-title">个人工作台</h1>
              <p className="onboarding-subtitle">首次使用 · 初始化机主账号</p>
            </div>
          </div>
          <span className="onboarding-mode-pill">{flow.mode === 'cloud' ? '云端模式' : '单机模式'}</span>
        </header>
        {content}
      </section>
    </main>
  );
  const errorBox = error ? <div className="login-error" role="alert" data-onboarding-error="true">{error}</div> : null;
  const field = (id: string, label: string, input: React.ReactNode) => <div><label className="field-label" htmlFor={id}>{label}</label>{input}</div>;
  const primary = (label: string, action: string, onClick: () => void, disabled = busy) => (
    <button type="button" className="login-btn" disabled={disabled} data-action={action} onClick={onClick}>{label}</button>
  );
  const ghost = (label: string, action: string, onClick: () => void, disabled = busy) => (
    <button type="button" className="btn btn-sm btn-ghost" disabled={disabled} data-action={action} onClick={onClick}>{label}</button>
  );

  if (entry === 'recovery') {
    return wrap(
      <div className="login-form">
        <p className="muted small">本机检测到已有账号，但机主状态需要先确认或恢复。为避免覆盖原有数据，这里不会重新创建机主账号。</p>
        <div className="onboarding-card" role="alert" data-recovery-state={status.state}>
          <strong>需要先在本地确认机主</strong>
          <span className="muted small">{status.recoveryHint || '请按本地恢复指引处理后再登录'}</span>
        </div>
        <button type="button" className="login-btn" onClick={onGoLogin}>使用账号密码登录</button>
      </div>
    );
  }
  if (alreadyInitialized) {
    return wrap(
      <div className="login-form">
        <p className="muted small">这个工作台已经有账号了，请直接登录。原机主账号不会被替换。</p>
        {primary('已有账号，请直接登录', 'go-login', onGoLogin, false)}
      </div>
    );
  }
  if (flow.step === 'deployer') {
    return wrap(
      <div className="login-form onboarding-stack">
        {agentSetupCard}
        <div className="onboarding-divider"><span>部署者验证（自动或手动共用）</span></div>
        <form className="login-form onboarding-deployer-form" onSubmit={(e) => { e.preventDefault(); handleVerifyDeployer(); }} noValidate>
          {field('onboarding-deployer-code', '部署者验证码', <input id="onboarding-deployer-code" className="input" type="text" value={flow.deployerCode} onChange={(e) => setFlow((prev) => ({ ...prev, deployerCode: e.target.value }))} placeholder="输入部署者提供的一次性验证码" autoComplete="off" autoFocus />)}
          {errorBox}
          <button type="submit" className="btn onboarding-btn-outline" disabled={busy} data-action="verify-deployer">{busy ? '正在验证…' : '验证部署者'}</button>
          <div className="onboarding-footer-links">
            {ghost('取消', 'cancel-deployer', () => void handleCancelToStart())}
          </div>
        </form>
      </div>
    );
  }
  if (flow.step === 'choose') {
    return wrap(
      <div className="login-form onboarding-stack">
        {flow.mode === 'cloud' ? <p className="onboarding-verified" data-deployer-verified="true">部署者已验证，请选择初始化方式。</p> : null}
        {errorBox}
        {agentSetupCard}
        <div className="onboarding-divider"><span>或</span></div>
        <section className="onboarding-manual-box" aria-label="我自己手动填写">
          <div className="onboarding-manual-copy">
            <strong className="onboarding-manual-title">我自己手动填写</strong>
            <span className="onboarding-muted">在本页输入用户名和密码</span>
          </div>
          <button type="button" className="btn onboarding-btn-outline onboarding-manual-btn" data-action="manual" onClick={() => { setError(''); setFlow((prev) => startManualFromChoose(prev)); }}>手动创建</button>
        </section>
        <div className="onboarding-footer-links">
          {flow.mode === 'cloud' ? ghost('取消验证', 'cancel-to-start', () => void handleCancelToStart()) : null}
          {ghost('已有账号，直接登录', 'go-login', () => void handleCancelAndLogin(), false)}
        </div>
      </div>
    );
  }
  if (flow.step === 'assist') {
    return wrap(
      <div className="login-form">
        <p className="muted small">助手只协助填写账号名、显示名这类公开选项。密码绝不会交给助手，也不会出现在对话里；下一步会交回给你本人在本页输入。如果助手向你索要密码，请直接拒绝并继续手动创建。</p>
        <form className="login-form" onSubmit={(e) => { e.preventDefault(); if (!flow.preview) handlePreviewAssist(); }} noValidate>
          {field('assist-username', '账号名', <input id="assist-username" className="input" type="text" value={flow.assist.username} onChange={(e) => setAssist({ username: e.target.value })} placeholder="助手帮你填写的账号名" autoFocus />)}
          {field('assist-display-name', '显示名', <input id="assist-display-name" className="input" type="text" value={flow.assist.displayName} onChange={(e) => setAssist({ displayName: e.target.value })} placeholder="可选" />)}
          {flow.mode === 'standalone' ? (
            <label className="muted small" htmlFor="assist-passcode-lock">
              <input id="assist-passcode-lock" type="checkbox" checked={flow.assist.enablePasscodeLock} onChange={(e) => setAssist({ enablePasscodeLock: e.target.checked })} /> 重启时需要输入口令解锁
            </label>
          ) : null}
          {!flow.preview ? <button type="submit" className="login-btn" disabled={busy} data-action="assist-preview">{busy ? '正在生成预览…' : '让助手生成待建账号预览'}</button> : null}
          {flow.preview ? (
            <div className="onboarding-card" data-assist-preview="true">
              <strong>待创建账号预览</strong>
              <span className="muted small">账号名：{flow.preview.username}</span>
              <span className="muted small">显示名：{flow.preview.displayName}</span>
              {flow.mode === 'standalone' ? <span className="muted small">重启解锁口令：{flow.preview.enablePasscodeLock ? '开启' : '关闭'}</span> : null}
              <span className="muted small">每日一知 / 新闻：默认关闭（进入后可按需开启）</span>
              <span className="muted small">密码：仍未设置，下一步由你本人输入</span>
            </div>
          ) : null}
          {errorBox}
          {flow.preview ? primary('确认，由我本人设置口令', 'assist-confirm', () => { setError(''); setFlow((prev) => confirmAssistToPassword(prev)); }) : null}
          {ghost('助手不可用/断联，改我自己填', 'assist-manual', () => { setError(''); setFlow((prev) => switchAssistToManual(prev)); })}
          {ghost('取消协助', 'assist-cancel', () => { setError(''); setFlow((prev) => cancelAssistToChoose(prev)); })}
        </form>
      </div>
    );
  }
  if (flow.step === 'done') {
    return wrap(
      <div className="login-form">
        <p className="muted small" data-assist-complete="true">账号已创建完成（{completedMask}）。没有把口令或登录令牌发给助手，助手只需要知道账号已经建好。</p>
        <p className="muted small">每日一知和新闻默认关闭，进入工作台后可在设置里按需开启。</p>
        {primary('进入工作台', 'enter-workspace', () => void onCompleted({ csrfToken: pendingCsrfRef.current }), false)}
      </div>
    );
  }

  const assistedPassword = flow.step === 'assist_password';
  return wrap(
    <div className="login-form onboarding-manual-form">
      <p className="onboarding-muted">
        {assistedPassword
          ? '助手已预填公开信息，请在本页设置密码。'
          : flow.mode === 'standalone'
            ? '留空密码可免密进入，更多功能进入后在设置里开启。'
            : '填写账号信息，每日一知和新闻默认关闭。'}
      </p>
      <form className="login-form onboarding-manual-form" onSubmit={(e) => { e.preventDefault(); handleCreateOwner(assistedPassword); }} noValidate>
        {field('onboarding-username', '账号名', <input id="onboarding-username" className="input" type="text" value={flow.manual.username} onChange={(e) => setManual({ username: e.target.value })} placeholder="例如：zhangsan" autoComplete="username" autoFocus />)}
        {field('onboarding-display-name', '显示名', <input id="onboarding-display-name" className="input" type="text" value={flow.manual.displayName} onChange={(e) => setManual({ displayName: e.target.value })} placeholder="可选，默认和账号名一致" />)}
        {field('onboarding-password', flow.mode === 'standalone' ? '密码（可选）' : '密码', <input id="onboarding-password" className="input" type="password" value={flow.manual.password} onChange={(e) => setManual({password: e.target.value})} placeholder={flow.mode === 'cloud' ? '至少 8 位' : '至少 6 位，留空可免密'} autoComplete="new-password" />)}
        {field('onboarding-confirm-password', '确认密码', <input id="onboarding-confirm-password" className="input" type="password" value={flow.manual.confirmPassword} onChange={(e) => setManual({ confirmPassword: e.target.value })} placeholder="再输入一次密码" autoComplete="new-password" />)}
        {flow.mode === 'standalone' ? (
          <label className="muted small" htmlFor="onboarding-passcode-lock">
            <input id="onboarding-passcode-lock" type="checkbox" checked={flow.manual.enablePasscodeLock} onChange={(e) => setManual({ enablePasscodeLock: e.target.checked })} /> 重启时需要输入口令解锁
          </label>
        ) : null}
        {errorBox}
        <button type="submit" className="login-btn" disabled={busy} data-action="create-owner">{busy ? '正在创建…' : '创建机主账号'}</button>
        {assistedPassword ? ghost('取消协助', 'assist-cancel', () => { setError(''); setFlow((prev) => cancelAssistToChoose(prev)); }) : ghost('返回上一步', 'cancel-owner', () => void handleCancelToStart())}
      </form>
      {assistedPassword ? ghost('助手断联了，改我自己填', 'assist-manual', () => { setError(''); setFlow((prev) => switchAssistToManual(prev)); }) : null}
    </div>
  );
}
