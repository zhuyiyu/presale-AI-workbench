import React, { useEffect, useState } from 'react';
import { BrandLogoIcon } from '../components/Icons';
import { ApiError } from '../lib/api';
import { extractStandaloneLockIssue, resolveStandaloneUiMode, useWorkbench } from '../store/useWorkbenchStore';

export function formatStandaloneLoginError(
  err: unknown,
  isStandaloneLocked: boolean,
  singlePassword = true
): string {
  if (err instanceof ApiError && /[\u4e00-\u9fff]/.test(err.message)) return err.message.trim();
  if (isStandaloneLocked) return '解锁失败，请检查口令或重试';
  if (err instanceof Error && /[\u4e00-\u9fff]/.test(err.message)) return err.message;
  return singlePassword ? '登录失败，请检查密码或重试' : '登录失败，请检查账号密码或重试';
}

export function LoginView() {
  const {
    login,
    edition,
    standaloneDesktop,
    standaloneLockEnabled,
    standaloneLockIssue,
    setStandaloneLockIssue,
    logoutError,
  } = useWorkbench();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [showAccountSwitch, setShowAccountSwitch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const uiMode = resolveStandaloneUiMode({ standaloneDesktop, standaloneLockEnabled, standaloneLockIssue });
  const isStandaloneLocked = uiMode === 'unlock';
  const isRecoveryBlocked = uiMode === 'recovery';
  const recoveryMessage = standaloneLockIssue?.message || '';
  const showUsername =
    !isStandaloneLocked && (edition === 'enterprise' || showAccountSwitch);

  useEffect(() => {
    if (isRecoveryBlocked) {
      setPassword('');
      setError('');
    }
  }, [isRecoveryBlocked]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isRecoveryBlocked) return;
    setError('');
    const singlePassword =
      isStandaloneLocked || (edition === 'personal' && !showAccountSwitch);
    if (singlePassword) {
      if (!password) {
        setError(isStandaloneLocked ? '请输入口令' : '请输入密码');
        return;
      }
    } else if (!username.trim() || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setSubmitting(true);
    try {
      await login(singlePassword ? '' : username.trim(), password);
    } catch (err) {
      setPassword('');
      const issue = extractStandaloneLockIssue(err);
      if (issue) {
        setStandaloneLockIssue(issue);
        setError('');
      } else {
        setError(formatStandaloneLoginError(err, isStandaloneLocked, singlePassword));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="login-shell">
      <section className="login-card" aria-labelledby="login-title">
        <div className="login-brand-row">
          <span className="brand-mark" aria-hidden="true">
            <BrandLogoIcon />
          </span>
          <div>
            <h1 id="login-title" className="login-title">
              个人工作台
            </h1>
          </div>
        </div>

        {isRecoveryBlocked ? (
          <div className="login-form">
            <div className="login-error" role="alert" data-standalone-lock-recovery="true">
              {recoveryMessage}
            </div>
          </div>
        ) : (
          <form className="login-form" onSubmit={handleSubmit} noValidate>
            {logoutError ? (
              <div className="login-error" role="alert">
                {logoutError}
              </div>
            ) : null}
            {showUsername ? (
              <div>
                <label className="field-label" htmlFor="login-username">
                  用户名
                </label>
                <input
                  id="login-username"
                  className="input"
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="请输入用户名"
                  autoFocus
                />
              </div>
            ) : null}

            <div>
              <label className="field-label" htmlFor="login-password">
                {isStandaloneLocked ? '口令' : showUsername ? '密码' : '访问密码'}
              </label>
              <input
                key={showUsername ? 'password-multi' : 'password-single'}
                id="login-password"
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isStandaloneLocked ? '请输入口令' : '请输入密码'}
                autoFocus={!showUsername}
              />
            </div>

            {error ? (
              <div className="login-error" role="alert">
                {error}
              </div>
            ) : null}

            <button type="submit" className="login-btn" disabled={submitting}>
              {isStandaloneLocked
                ? submitting
                  ? '解锁中…'
                  : '解锁'
                : submitting
                  ? '正在登录…'
                  : '进入工作台'}
            </button>

            {!isStandaloneLocked && edition === 'personal' ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost login-switch-btn"
                onClick={() => {
                  setShowAccountSwitch((v) => !v);
                  setError('');
                }}
              >
                {showAccountSwitch ? '返回单密码登录' : '使用其他账号登录'}
              </button>
            ) : null}
          </form>
        )}

        {!isStandaloneLocked && !isRecoveryBlocked ? (
          <p className="login-hint">24 小时内免重复登录</p>
        ) : null}
      </section>
    </main>
  );
}
