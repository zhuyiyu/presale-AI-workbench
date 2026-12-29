import React, { useEffect, useRef, useState } from 'react';
import type { ProjectBrief } from '@workbench/shared';
import { apiFetch } from '../lib/api';
import { useWorkbench } from '../store/useWorkbenchStore';

interface ProjectBriefDrawerProps {
  projectId: string;
  projectName: string;
  onClose: () => void;
}

function riskBadgeClass(risk?: string): string {
  const r = (risk || '').trim();
  if (r === '紧急' || r === '高') return 'badge badge-danger';
  if (r === '中') return 'badge badge-waiting';
  return 'badge badge-success';
}

function dueBadgeMeta(daysUntilDue: number | null): { label: string; className: string } | null {
  if (daysUntilDue === null) return null;
  if (daysUntilDue < 0) {
    return {
      label: `已逾期 ${Math.abs(daysUntilDue)} 天`,
      className: 'badge badge-danger tabular-nums',
    };
  }
  if (daysUntilDue === 0) {
    return { label: '今天到期', className: 'badge badge-warn' };
  }
  return {
    label: `剩余 ${daysUntilDue} 天`,
    className: 'badge badge-muted tabular-nums',
  };
}

function CheckIcon() {
  return (
    <svg
      className="v31-brief-check-icon"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
    </svg>
  );
}

export function ProjectBriefDrawer({ projectId, projectName, onClose }: ProjectBriefDrawerProps) {
  const { showToast } = useWorkbench();
  const [days, setDays] = useState(7);
  const [brief, setBrief] = useState<ProjectBrief | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedKind, setCopiedKind] = useState<'plain' | 'markdown' | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg('');
    void apiFetch<{ ok: true; brief: ProjectBrief }>(
      `/api/projects/${encodeURIComponent(projectId)}/brief?days=${days}`
    )
      .then((res) => {
        if (active) setBrief(res.brief);
      })
      .catch((err) => {
        if (active) {
          setBrief(null);
          setErrorMsg(err instanceof Error ? err.message : '无法生成项目同步卡');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [days, projectId]);

  const copyContent = async (text: string, label: string, kind: 'plain' | 'markdown') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKind(kind);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKind(null);
      }, 1800);
      showToast(`已复制${label}`);
    } catch {
      showToast('剪贴板复制失败，请手动选中复制', 'error');
    }
  };

  const dueMeta = brief ? dueBadgeMeta(brief.daysUntilDue) : null;

  return (
    <div
      className="v31-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`${projectName} 30 秒同步卡`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="v31-drawer-panel">
        <div className="modal-head v31-drawer-head">
          <div className="v31-drawer-title-group">
            <h3 className="modal-title">30 秒对外同步卡</h3>
            <p className="muted small v31-drawer-project-name">{projectName}</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭同步卡">
            ✕
          </button>
        </div>

        <div className="toolbar v31-drawer-toolbar">
          <div className="toolbar-group">
            <span className="muted small">统计窗口</span>
            <select
              className="select select-sm"
              value={days}
              aria-label="同步卡统计天数"
              onChange={(e) => setDays(Number(e.target.value))}
            >
              <option value={7}>近 7 天 / 未来 7 天</option>
              <option value={14}>近 14 天 / 未来 14 天</option>
              <option value={30}>近 30 天 / 未来 30 天</option>
            </select>
          </div>
          {brief ? (
            <div className="toolbar-group v31-drawer-copy-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() =>
                  void copyContent(brief.plainText, '纯文本（适合微信/飞书）', 'plain')
                }
              >
                {copiedKind === 'plain' ? '已复制纯文本' : '复制纯文本'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void copyContent(brief.markdown, 'Markdown', 'markdown')}
              >
                {copiedKind === 'markdown' ? '已复制 Markdown' : '复制 Markdown'}
              </button>
            </div>
          ) : null}
        </div>

        <div className="v31-drawer-body">
          {loading ? (
            <div className="v31-brief-loading muted small">正在汇总项目同步卡…</div>
          ) : errorMsg ? (
            <div className="empty-state">
              <strong>{errorMsg}</strong>
              <span className="muted small">隐私隔离项目不生成对外同步卡</span>
            </div>
          ) : brief ? (
            <div className="v31-brief-stack">
              <section className="v31-brief-section" data-brief-section="overview">
                <div className="v31-brief-section-head">
                  <h4>项目概况</h4>
                  <span className={riskBadgeClass(brief.risk)}>风险 {brief.risk || '低'}</span>
                </div>
                <div className="v31-brief-meta-grid">
                  <div className="v31-brief-meta-cell">
                    <span className="v31-brief-meta-label">当前阶段</span>
                    <span className="v31-brief-meta-value">
                      <span className="badge badge-info">{brief.stage || '进行中'}</span>
                    </span>
                  </div>
                  <div className="v31-brief-meta-cell">
                    <span className="v31-brief-meta-label">客户 / 关联方</span>
                    <span className="v31-brief-meta-value">{brief.client || '内部项目'}</span>
                  </div>
                  <div className="v31-brief-meta-cell v31-brief-meta-cell-wide">
                    <span className="v31-brief-meta-label">目标节点</span>
                    <span className="v31-brief-meta-value v31-brief-meta-due">
                      <span className="tabular-nums">{brief.dueDate || '未设置'}</span>
                      {dueMeta ? <span className={dueMeta.className}>{dueMeta.label}</span> : null}
                    </span>
                  </div>
                </div>
                {brief.progressSummary ? (
                  <p className="v31-brief-summary">{brief.progressSummary}</p>
                ) : null}
              </section>

              <section className="v31-brief-section" data-brief-section="recent">
                <div className="v31-brief-section-head">
                  <h4>
                    近 {brief.windowDays} 天推进
                    <span className="badge badge-success tabular-nums">
                      {brief.recentCompleted.length}
                    </span>
                  </h4>
                </div>
                {brief.recentCompleted.length === 0 ? (
                  <div className="v31-brief-empty">暂无已完成记录</div>
                ) : (
                  <ul className="v31-brief-list">
                    {brief.recentCompleted.map((item, idx) => (
                      <li key={idx} className="v31-brief-row v31-brief-row-done">
                        <span className="v31-brief-done-mark" aria-hidden="true">
                          <CheckIcon />
                        </span>
                        <span className="v31-brief-row-title">{item.title}</span>
                        {item.completedAt ? (
                          <span className="v31-brief-row-date tabular-nums">
                            {item.completedAt.slice(0, 10)}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="v31-brief-section" data-brief-section="blockers">
                <div className="v31-brief-section-head">
                  <h4>
                    当前卡点与等待
                    <span
                      className={`badge tabular-nums ${
                        brief.blockersAndWaiting.some((b) => b.kind === 'overdue')
                          ? 'badge-danger'
                          : brief.blockersAndWaiting.length > 0
                            ? 'badge-waiting'
                            : 'badge-muted'
                      }`}
                    >
                      {brief.blockersAndWaiting.length}
                    </span>
                  </h4>
                </div>
                {brief.blockersAndWaiting.length === 0 ? (
                  <div className="v31-brief-empty">暂无逾期或等待阻塞项</div>
                ) : (
                  <ul className="v31-brief-list">
                    {brief.blockersAndWaiting.map((b, idx) => (
                      <li key={idx} className="v31-brief-row v31-brief-row-blocker">
                        <span
                          className={`badge ${b.kind === 'waiting' ? 'badge-waiting' : 'badge-danger'}`}
                        >
                          {b.kind === 'waiting' ? '等待' : '逾期'}
                        </span>
                        <div className="v31-brief-row-main">
                          <span className="v31-brief-row-title">{b.title}</span>
                          <div className="v31-brief-row-sub muted small">
                            {b.kind === 'waiting' ? (
                              <>
                                {b.contact ? <span>对接：{b.contact}</span> : null}
                                {b.waitDays > 0 ? (
                                  <span className="tabular-nums">已等 {b.waitDays} 天</span>
                                ) : null}
                                {b.followUpDate ? (
                                  <span className="tabular-nums">跟进 {b.followUpDate}</span>
                                ) : null}
                                {b.followUpCount > 0 ? (
                                  <span className="tabular-nums">已催 {b.followUpCount} 次</span>
                                ) : null}
                              </>
                            ) : (
                              <span className="v31-brief-overdue-text tabular-nums">
                                已超期 {b.waitDays} 天
                              </span>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="v31-brief-section" data-brief-section="next">
                <div className="v31-brief-section-head">
                  <h4>
                    未来 {brief.windowDays} 天计划
                    <span className="badge badge-info tabular-nums">{brief.nextActions.length}</span>
                  </h4>
                </div>
                {brief.nextActions.length === 0 ? (
                  <div className="v31-brief-empty">{brief.nextStep || '暂无已排期待办'}</div>
                ) : (
                  <ul className="v31-brief-list">
                    {brief.nextActions.map((a, idx) => (
                      <li key={idx} className="v31-brief-row v31-brief-row-next">
                        <span
                          className={`badge ${a.kind === 'event' ? 'badge-info' : 'badge-muted'}`}
                        >
                          {a.kind === 'event' ? '日程' : '待办'}
                        </span>
                        <span className="v31-brief-row-title">{a.title}</span>
                        {a.date ? (
                          <span className="v31-brief-row-date tabular-nums">
                            {a.date}
                            {a.time ? ` ${a.time}` : ''}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
