import React, { useEffect, useState } from 'react';
import type { ProjectBrief } from '@workbench/shared';
import { apiFetch } from '../lib/api';
import { useWorkbench } from '../store/useWorkbenchStore';

interface ProjectBriefDrawerProps {
  projectId: string;
  projectName: string;
  onClose: () => void;
}

export function ProjectBriefDrawer({ projectId, projectName, onClose }: ProjectBriefDrawerProps) {
  const { showToast } = useWorkbench();
  const [days, setDays] = useState(7);
  const [brief, setBrief] = useState<ProjectBrief | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');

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

  const copyContent = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制${label}`);
    } catch {
      showToast('剪贴板复制失败，请手动选中复制', 'error');
    }
  };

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
        <div className="modal-head">
          <div>
            <h3 className="modal-title">30 秒对外同步卡</h3>
            <p className="muted small">{projectName} · 可直接口播或发群</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭同步卡">
            ✕
          </button>
        </div>

        <div className="toolbar">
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
            <div className="toolbar-group">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void copyContent(brief.plainText, '纯文本（适合微信/飞书）')}
              >
                复制纯文本
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void copyContent(brief.markdown, 'Markdown')}
              >
                复制 Markdown
              </button>
            </div>
          ) : null}
        </div>

        {loading ? (
          <div className="muted small">正在汇总项目同步卡…</div>
        ) : errorMsg ? (
          <div className="empty-state">
            <strong>{errorMsg}</strong>
            <span className="muted small">隐私隔离项目不生成对外同步卡</span>
          </div>
        ) : brief ? (
          <>
            <section className="v31-brief-section">
              <h4>1. 项目概况</h4>
              <div className="small">
                阶段：<strong>{brief.stage || '进行中'}</strong>
                {brief.client ? ` ｜ 客户：${brief.client}` : ''}
                {` ｜ 风险：${brief.risk || '低'}`}
                {brief.dueDate
                  ? ` ｜ 节点：${brief.dueDate}${
                      brief.daysUntilDue !== null
                        ? brief.daysUntilDue < 0
                          ? `（已逾期 ${Math.abs(brief.daysUntilDue)} 天）`
                          : brief.daysUntilDue === 0
                            ? '（今天）'
                            : `（剩余 ${brief.daysUntilDue} 天）`
                        : ''
                    }`
                  : ''}
              </div>
              {brief.progressSummary ? (
                <p className="muted small">{brief.progressSummary}</p>
              ) : null}
            </section>

            <section className="v31-brief-section">
              <h4>2. 近 {brief.windowDays} 天推进</h4>
              {brief.recentCompleted.length === 0 ? (
                <div className="muted small">暂无已完成记录</div>
              ) : (
                <ul className="v31-brief-list">
                  {brief.recentCompleted.map((item, idx) => (
                    <li key={idx}>
                      {item.title}
                      {item.completedAt ? `（${item.completedAt.slice(0, 10)}）` : ''}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="v31-brief-section">
              <h4>3. 当前卡点与等待</h4>
              {brief.blockersAndWaiting.length === 0 ? (
                <div className="muted small">暂无逾期或等待阻塞项</div>
              ) : (
                <ul className="v31-brief-list">
                  {brief.blockersAndWaiting.map((b, idx) => (
                    <li key={idx}>
                      {b.kind === 'waiting'
                        ? `[等待] ${b.title}${b.contact ? `（对接：${b.contact}）` : ''}${b.waitDays > 0 ? `，已等 ${b.waitDays} 天` : ''}`
                        : `[逾期] ${b.title}（已超期 ${b.waitDays} 天）`}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="v31-brief-section">
              <h4>4. 未来 {brief.windowDays} 天计划</h4>
              {brief.nextActions.length === 0 ? (
                <div className="muted small">{brief.nextStep || '暂无已排期待办'}</div>
              ) : (
                <ul className="v31-brief-list">
                  {brief.nextActions.map((a, idx) => (
                    <li key={idx}>
                      [{a.kind === 'event' ? '日程' : '待办'}] {a.title}
                      {a.date ? `（${a.date}${a.time ? ` ${a.time}` : ''}）` : ''}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}
