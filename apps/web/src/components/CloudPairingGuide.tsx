import React, { useMemo, useRef, useState } from 'react';
import { BrandLogoIcon } from './Icons';
import { normalizeHttpOrigin } from '../lib/api';
import { saveWidgetConnectionLocked } from '../lib/offline/sync-queue';
import { createPairingController, persistPairingIfCurrent, type PairedWidgetUser, type WidgetPairingInput } from '../lib/onboarding-flow';

export interface CloudPairingGuideProps {
  variant?: 'page' | 'widget';
  initialServerUrl?: string;
  initialToken?: string;
  useCredentialStore?: boolean;
  onPaired?: (config: WidgetPairingInput, user: PairedWidgetUser) => void;
  onDone?: () => void;
  onUnpair?: () => void;
  onCancel?: () => void;
}

export function CloudPairingGuide({
  variant = 'page', initialServerUrl = '', initialToken = '', useCredentialStore = false,
  onPaired, onDone, onUnpair, onCancel,
}: CloudPairingGuideProps) {
  const page = variant === 'page';
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [token, setToken] = useState(initialToken);
  const [busy, setBusy] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [connected, setConnected] = useState<{ config: WidgetPairingInput; user: PairedWidgetUser } | null>(null);
  const controllerRef = useRef<ReturnType<typeof createPairingController> | null>(null);
  const committingRef = useRef(false);
  if (!controllerRef.current) controllerRef.current = createPairingController();
  const controller = controllerRef.current;
  const pendingOrigin = useMemo(() => normalizeHttpOrigin(serverUrl), [serverUrl]);
  const hadExistingPairing = Boolean(initialServerUrl.trim() || initialToken.trim());
  const persist = (config: WidgetPairingInput) => saveWidgetConnectionLocked(config, { useCredentialStore });

  const handlePair = () => {
    if (busy) return;
    setError(''); setNotice('');
    const pending = controller.pair({ serverUrl, token });
    const startedSeq = controller.currentSeq();
    let enteredCommit = false;
    const persistAttempt = (config: WidgetPairingInput, shouldCommit?: () => boolean) =>
      saveWidgetConnectionLocked(config, {
        useCredentialStore,
        shouldCommit: shouldCommit ? () => {
          if (!shouldCommit()) return false;
          enteredCommit = true; committingRef.current = true; setCommitting(true);
          return true;
        } : undefined,
      });
    setBusy(true);
    void (async () => {
      try {
        const outcome = await pending;
        if (outcome.status === 'paired') {
          const saved = await persistPairingIfCurrent(controller, outcome, persistAttempt);
          if (saved.status === 'saved') {
            const config = { serverUrl: outcome.serverUrl, token: outcome.token };
            setConnected({ config, user: outcome.user }); setNotice('');
            onPaired?.(config, outcome.user);
          } else if (saved.status === 'failed') setError(saved.error);
          else if (controller.isCurrent(outcome.seq)) setError('连接已失效，请重新尝试');
          return;
        }
        if (outcome.status !== 'stale' && outcome.status !== 'cancelled') setError(outcome.error);
      } finally {
        if (enteredCommit) { committingRef.current = false; setCommitting(false); }
        if (controller.isCurrent(startedSeq)) setBusy(false);
      }
    })();
  };
  const handleCancel = () => {
    if (committingRef.current) return;
    controller.cancel(); setBusy(false); setError(''); setServerUrl(''); setToken('');
    setNotice('已取消配对，填好地址和密钥后可以重新连接');
    onCancel?.();
  };
  const handleUnpair = () => {
    controller.cancel(); setBusy(true); setError(''); setNotice('');
    void (async () => {
      try {
        const res = await persist({ serverUrl: '', token: '' });
        if (!res.ok) { setError(res.error || '解除配对失败，请重试'); return; }
        setConnected(null); setServerUrl(''); setToken('');
        setNotice('已解除本机配对，云端账号和数据不会受影响');
        onUnpair?.();
      } finally { setBusy(false); }
    })();
  };

  const inputClass = page ? 'input' : 'input input-sm';
  const primaryClass = page ? 'login-btn' : 'btn btn-primary btn-sm';
  const header = page ? (
    <div className="login-brand-row">
      <span className="brand-mark" aria-hidden="true"><BrandLogoIcon /></span>
      <div><h1 id="pairing-title" className="login-title">连接已有工作台</h1></div>
    </div>
  ) : <strong>连接已有工作台</strong>;
  const content = connected ? (
    <>
      <p className="muted small">已经连接到工作台，账号身份如下：</p>
      <div className="onboarding-card" data-paired-user={connected.user.userId}>
        <strong>{connected.user.displayName || connected.user.username}</strong>
        <span className="muted small">账号名：{connected.user.username}</span>
        <span className="muted small">工作台：{connected.config.serverUrl}</span>
      </div>
      <p className="muted small">连接已保存在本机，下次打开会自动恢复。</p>
      <div className="toolbar">
        {onDone ? <button type="button" className={primaryClass} onClick={onDone}>开始使用</button> : null}
        <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={handleUnpair}>解除配对</button>
      </div>
    </>
  ) : (
    <form className="login-form" onSubmit={(e) => { e.preventDefault(); handlePair(); }} noValidate>
      {header}
      <p className="muted small">填写已有云端工作台的地址，以及设置页里生成的个人访问密钥。连接后会显示对应账号。</p>
      <div>
        <label className="field-label" htmlFor="pairing-server-url">工作台地址</label>
        <input id="pairing-server-url" className={inputClass} type="url" aria-label="工作台服务器地址" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} placeholder="https://your-workbench.example.com" autoComplete="url" />
      </div>
      {pendingOrigin ? <p className="muted small" data-pairing-target={pendingOrigin}>待连接的工作台：{pendingOrigin}</p> : null}
      <div>
        <label className="field-label" htmlFor="pairing-token">个人访问密钥</label>
        <input id="pairing-token" className={inputClass} type="password" aria-label="个人访问密钥" value={token} onChange={(e) => setToken(e.target.value)} placeholder="个人访问密钥 wba_..." autoComplete="off" />
      </div>
      {error ? <div className="login-error" role="alert" data-pairing-error="true">{error}</div> : null}
      {notice ? <p className="login-hint" role="status">{notice}</p> : null}
      <button type="submit" className={primaryClass} disabled={busy}>{busy ? '正在连接…' : '保存并连接'}</button>
      <div className="toolbar">
        <button type="button" className="btn btn-sm btn-ghost" disabled={committing} data-action="cancel-pairing" onClick={handleCancel}>取消</button>
        {hadExistingPairing ? <button type="button" className="btn btn-sm btn-ghost" disabled={busy} data-action="unpair" onClick={handleUnpair}>解除配对</button> : null}
      </div>
    </form>
  );
  if (page) {
    return <main className="login-shell"><section className="login-card" aria-labelledby="pairing-title">{content}</section></main>;
  }
  return <div className="widget-connect-box">{content}</div>;
}
