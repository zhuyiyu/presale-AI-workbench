import React, { useEffect, useState } from 'react';
import {
  confirmDesktopCloseAction,
  loadDesktopCloseBehavior,
  subscribeDesktopCloseRequested,
  type DesktopCloseChoice,
} from '../lib/desktop-ipc';

export interface DesktopCloseConfirmModalProps {
  open: boolean;
  initialChoice?: DesktopCloseChoice;
  initialRemember?: boolean;
  onClose: () => void;
  onConfirm?: (choice: DesktopCloseChoice, remember: boolean) => void | Promise<void>;
}

export function DesktopCloseConfirmModal({
  open,
  initialChoice = 'exit',
  initialRemember = true,
  onClose,
  onConfirm,
}: DesktopCloseConfirmModalProps) {
  const [choice, setChoice] = useState<DesktopCloseChoice>(initialChoice);
  const [remember, setRemember] = useState<boolean>(initialRemember);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setChoice(initialChoice);
    setRemember(initialRemember);
    setSubmitting(false);
  }, [open, initialChoice, initialRemember]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      if (onConfirm) await onConfirm(choice, remember);
      else await confirmDesktopCloseAction(choice, remember);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" data-desktop-close-modal="true" onClick={(e) => { if (e.target === e.currentTarget && !submitting) onClose(); }}>
      <div className="modal-card desktop-close-modal-card" role="dialog" aria-modal="true" aria-labelledby="desktop-close-confirm-title">
        <div className="modal-head">
          <div>
            <h2 id="desktop-close-confirm-title" className="modal-title">关闭主窗口</h2>
            <p className="muted small">请选择点击右上角关闭按钮时的操作。</p>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" aria-label="关闭弹窗" disabled={submitting} onClick={onClose}>✕</button>
        </div>
        <div className="modal-body desktop-close-options" role="radiogroup" aria-label="关闭窗口行为">
          <label className={`desktop-close-option${choice === 'exit' ? ' is-selected' : ''}`} data-close-option="exit">
            <input type="radio" name="desktop-close-choice" value="exit" checked={choice === 'exit'} onChange={() => setChoice('exit')} />
            <span className="desktop-close-option-body">
              <span className="desktop-close-option-title">完全退出</span>
              <span className="desktop-close-option-desc">关闭主窗口并退出桌面端进程</span>
            </span>
          </label>
          <label className={`desktop-close-option${choice === 'tray' ? ' is-selected' : ''}`} data-close-option="tray">
            <input type="radio" name="desktop-close-choice" value="tray" checked={choice === 'tray'} onChange={() => setChoice('tray')} />
            <span className="desktop-close-option-body">
              <span className="desktop-close-option-title">最小化到系统托盘</span>
              <span className="desktop-close-option-desc">隐藏主窗口并保留在托盘图标中，可随时点击恢复</span>
            </span>
          </label>
          <label className="desktop-close-remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>记住我的选择（可在设置中修改）</span>
          </label>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" disabled={submitting} onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={submitting} onClick={() => void handleConfirm()}>
            {submitting ? '处理中…' : '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function DesktopCloseConfirmHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => subscribeDesktopCloseRequested((payload) => {
    const saved = loadDesktopCloseBehavior();
    if (!payload.forceAsk && (saved === 'exit' || saved === 'tray')) {
      void confirmDesktopCloseAction(saved, false);
      return;
    }
    setOpen(true);
  }), []);
  return <DesktopCloseConfirmModal open={open} onClose={() => setOpen(false)} />;
}
