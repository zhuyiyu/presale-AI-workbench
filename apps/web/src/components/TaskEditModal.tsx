import React, { useEffect, useState } from 'react';
import { todayYmdLocal } from '../lib/api';
import type { ProjectItem, TaskItem, WaitContactRole } from '../lib/types';
import { VoiceTextarea } from './VoiceInput';

interface TaskEditModalProps {
  task: TaskItem;
  projects: ProjectItem[];
  onClose: () => void;
  onSave: (patch: Record<string, unknown>, baseVersion: number) => Promise<void>;
  onDelete: (id: string, baseVersion: number) => Promise<void>;
}

export function TaskEditModal({
  task,
  projects,
  onClose,
  onSave,
  onDelete,
}: TaskEditModalProps) {
  const today = todayYmdLocal();
  const [title, setTitle] = useState(task.title);
  const [projectId, setProjectId] = useState(task.project_id ?? '');
  const [moduleName, setModuleName] = useState(task.module ?? '');
  const [status, setStatus] = useState(task.status);
  const [priority, setPriority] = useState(task.priority || '中');
  const [dueDate, setDueDate] = useState(task.due_date ?? '');
  const [followUpDate, setFollowUpDate] = useState(task.follow_up_date ?? '');
  const [waitingFor, setWaitingFor] = useState(task.waiting_for ?? '');
  const [waitContact, setWaitContact] = useState(task.wait_contact ?? '');
  const [waitContactRole, setWaitContactRole] = useState<WaitContactRole>(
    task.wait_contact_role ?? 'other'
  );
  const [estimatedMinutes, setEstimatedMinutes] = useState<string>(
    task.estimated_minutes ? String(task.estimated_minutes) : ''
  );
  const [scheduledDate, setScheduledDate] = useState(task.scheduled_date ?? '');
  const [scheduledStart, setScheduledStart] = useState(task.scheduled_start ?? '');
  const [scheduledEnd, setScheduledEnd] = useState(task.scheduled_end ?? '');
  const [pinnedTop3, setPinnedTop3] = useState(task.pinned_top3_date === today);
  const [note, setNote] = useState(task.note ?? '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || saving) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      await onSave(
        {
          id: task.id,
          title: title.trim(),
          projectId: projectId || null,
          module: moduleName.trim(),
          status,
          priority,
          dueDate,
          followUpDate,
          waitingFor: waitingFor.trim(),
          waitContact: waitContact.trim(),
          waitContactRole,
          estimatedMinutes: estimatedMinutes.trim() ? Math.max(0, Math.min(1440, Math.trunc(Number(estimatedMinutes) || 0))) : 0,
          scheduledDate,
          scheduledStart: scheduledDate ? scheduledStart : '',
          scheduledEnd: scheduledDate ? scheduledEnd : '',
          pinnedTop3Date: pinnedTop3 ? today : '',
          note,
        },
        task.version
      );
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="编辑任务详情">
      <div className="modal-card modal-card-wide modal-card-flex">
        <div className="modal-head">
          <h3 className="modal-title">编辑任务</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <form className="modal-form" onSubmit={handleSubmit}>
          <div className="modal-body form-grid">
          <div>
            <label className="field-label" htmlFor="edit-task-title">
              任务标题
            </label>
            <input
              id="edit-task-title"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              autoFocus
            />
          </div>

          <div className="form-row-2">
            <div>
              <label className="field-label" htmlFor="edit-task-proj">
                关联项目
              </label>
              <select
                id="edit-task-proj"
                className="select"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
              >
                <option value="">不关联项目</option>
                {projects
                  .filter((p) => p.status !== 'archived' || p.id === task.project_id)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="edit-task-mod">
                所属模块（选填）
              </label>
              <input
                id="edit-task-mod"
                className="input"
                value={moduleName}
                onChange={(e) => setModuleName(e.target.value)}
                placeholder="如：技术标书 / 客户沟通"
              />
            </div>
          </div>

          <div className="form-row-2">
            <div>
              <label className="field-label" htmlFor="edit-task-status">
                状态
              </label>
              <select
                id="edit-task-status"
                className="select"
                value={status}
                onChange={(e) => setStatus(e.target.value)}
              >
                <option value="todo">待办</option>
                <option value="in_progress">推进中</option>
                <option value="waiting">等待外部回复</option>
                <option value="done">已完成</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="edit-task-prio">
                优先级
              </label>
              <select
                id="edit-task-prio"
                className="select"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              >
                <option value="高">高</option>
                <option value="中">中</option>
                <option value="低">低</option>
              </select>
            </div>
          </div>

          <div className="form-row-2">
            <div>
              <label className="field-label" htmlFor="edit-task-due">
                截止日期
              </label>
              <input
                id="edit-task-due"
                className="input tabular-nums"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="edit-task-follow">
                跟进日期（等待时优先按此提醒）
              </label>
              <input
                id="edit-task-follow"
                className="input tabular-nums"
                type="date"
                value={followUpDate}
                onChange={(e) => setFollowUpDate(e.target.value)}
              />
            </div>
          </div>

          {status === 'waiting' ? (
            <div className="form-grid">
              <div>
                <label className="field-label" htmlFor="edit-task-waitfor">
                  等待事项 / 卡点说明
                </label>
                <input
                  id="edit-task-waitfor"
                  className="input"
                  value={waitingFor}
                  onChange={(e) => setWaitingFor(e.target.value)}
                  placeholder="如：等待客户确认参数"
                />
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="edit-task-contact">
                    对接人
                  </label>
                  <input
                    id="edit-task-contact"
                    className="input"
                    value={waitContact}
                    onChange={(e) => setWaitContact(e.target.value)}
                    placeholder="如：张工 / 厂商售前"
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="edit-task-contact-role">
                    对接人角色（匹配催办语气）
                  </label>
                  <select
                    id="edit-task-contact-role"
                    className="select"
                    value={waitContactRole}
                    onChange={(e) => setWaitContactRole(e.target.value as WaitContactRole)}
                  >
                    <option value="client">客户</option>
                    <option value="vendor">厂商 / 供应商</option>
                    <option value="colleague">内部同事</option>
                    <option value="leader">上级领导</option>
                    <option value="other">其他</option>
                  </select>
                </div>
              </div>
            </div>
          ) : null}

          <div className="form-row-2">
            <div>
              <label className="field-label" htmlFor="edit-task-est">
                预计用时（分钟，选填，供精力复盘）
              </label>
              <input
                id="edit-task-est"
                className="input tabular-nums"
                type="number"
                min={0}
                max={1440}
                step={15}
                value={estimatedMinutes}
                onChange={(e) => setEstimatedMinutes(e.target.value)}
                placeholder="默认 30"
              />
            </div>
          </div>

          <div className="form-row-3">
            <div>
              <label className="field-label" htmlFor="edit-task-sdate">
                日历排期日期
              </label>
              <input
                id="edit-task-sdate"
                className="input tabular-nums"
                type="date"
                value={scheduledDate}
                onChange={(e) => setScheduledDate(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="edit-task-sstart">
                开始时间
              </label>
              <input
                id="edit-task-sstart"
                className="input tabular-nums"
                type="time"
                disabled={!scheduledDate}
                value={scheduledStart}
                onChange={(e) => setScheduledStart(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="edit-task-send">
                结束时间
              </label>
              <input
                id="edit-task-send"
                className="input tabular-nums"
                type="time"
                disabled={!scheduledDate}
                value={scheduledEnd}
                onChange={(e) => setScheduledEnd(e.target.value)}
              />
            </div>
          </div>

          <label className="toolbar-group small">
            <input
              type="checkbox"
              checked={pinnedTop3}
              onChange={(e) => setPinnedTop3(e.target.checked)}
            />
            <span>置顶到今日聚焦 TOP 3（{today}）</span>
          </label>

          <div>
            <label className="field-label" htmlFor="edit-task-note">
              备注与执行细节
            </label>
            <VoiceTextarea
              id="edit-task-note"
              rows={3}
              value={note}
              onChange={setNote}
              projectId={projectId || null}
              placeholder="补充背景、交付要求或联系人…"
            />
          </div>
          </div>

          <div className="modal-foot modal-foot-split">
            <button
              type="button"
              className="btn btn-danger"
              disabled={saving}
              onClick={async () => {
                setSaving(true);
                try {
                  await onDelete(task.id, task.version);
                  onClose();
                } finally {
                  setSaving(false);
                }
              }}
            >
              删除任务
            </button>
            <div className="toolbar-group">
              <button type="button" className="btn" onClick={onClose}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? '保存中…' : '保存修改'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
