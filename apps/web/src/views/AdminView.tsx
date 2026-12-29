import React, { useCallback, useEffect, useState } from 'react';
import type { SystemRole } from '@workbench/shared';
import { IosSwitch } from '../components/IosSwitch';
import { apiFetch } from '../lib/api';
import type { AdminUserItem, AuditLogItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

export function AdminView() {
  const { actor, capabilities, runAction, showToast } = useWorkbench();
  const canManageAccounts = Boolean(capabilities?.manageAccounts);
  const isSuperCapable = Boolean(capabilities?.hostMemory);
  const [users, setUsers] = useState<AdminUserItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Create user modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<SystemRole>('member');

  // Reset password modal
  const [resetTarget, setResetTarget] = useState<AdminUserItem | null>(null);
  const [resetPwd, setResetPwd] = useState('');

  const loadAdminData = useCallback(async () => {
    setLoading(true);
    try {
      const [uRes, aRes] = await Promise.all([
        apiFetch<{ users: AdminUserItem[] }>('/api/admin/users'),
        apiFetch<{ logs: AuditLogItem[] }>('/api/admin/audit-logs?limit=50'),
      ]);
      setUsers(uRes.users);
      setAuditLogs(aRes.logs);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加载管理数据失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (canManageAccounts) {
      void loadAdminData();
    }
  }, [canManageAccounts, loadAdminData]);

  if (!actor || !canManageAccounts) {
    return (
      <div className="card empty-state">
        仅管理员可访问账号与权限管理后台。
      </div>
    );
  }

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction(
      'admin.user.create',
      {
        username: newUsername.trim(),
        displayName: newDisplayName.trim() || newUsername.trim(),
        password: newPassword,
        role: newRole,
      },
      { toastMessage: `已创建账号「${newUsername.trim()}」` }
    );
    setNewUsername('');
    setNewDisplayName('');
    setNewPassword('');
    setNewRole('member');
    setCreateOpen(false);
    await loadAdminData();
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    await runAction(
      'admin.user.reset_password',
      { userId: resetTarget.id, newPassword: resetPwd },
      { toastMessage: `已重置「${resetTarget.username}」密码` }
    );
    setResetPwd('');
    setResetTarget(null);
    await loadAdminData();
  };

  return (
    <div className="section-stack admin-page">
      <div className="toolbar">
        <div>
          <h2 className="card-title">账号、模块权限与 AI 策略管理</h2>
          <span className="muted small">非超级管理员默认隔离宿主机记忆与文档。</span>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => setCreateOpen(true)}
        >
          + 新建账号
        </button>
      </div>

      {loading ? (
        <div className="card empty-state">正在加载账号列表…</div>
      ) : (
        <div className="section-stack">
          {users.map((u) => {
            const isTargetSuper = u.role === 'super_admin';
            const canEditThis = isSuperCapable || !isTargetSuper;

            return (
              <section key={u.id} className="card">
                <div className="card-head">
                  <div className="toolbar-group">
                    <strong>{u.displayName || u.username}</strong>
                    <span className="muted small">@{u.username}</span>
                    <span className={`pill ${u.status === 'active' ? 'pill-green' : 'pill-red'}`}>
                      {u.status === 'active' ? '正常' : '已停用'}
                    </span>
                    <span className="pill pill-blue">{u.role}</span>
                  </div>

                  {canEditThis ? (
                    <div className="toolbar-group">
                      <select
                        className="select select-sm"
                        aria-label={`角色 ${u.username}`}
                        value={u.role}
                        onChange={async (e) => {
                          await runAction(
                            'admin.user.update_role',
                            { userId: u.id, role: e.target.value },
                            { toastMessage: '角色已更新' }
                          );
                          await loadAdminData();
                        }}
                      >
                        {isSuperCapable ? (
                          <option value="super_admin">超级管理员</option>
                        ) : null}
                        <option value="admin">管理员</option>
                        <option value="member">普通成员</option>
                        <option value="guest">访客</option>
                      </select>

                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setResetTarget(u);
                          setResetPwd('');
                        }}
                      >
                        重置密码
                      </button>

                      <button
                        type="button"
                        className={`btn btn-sm ${u.status === 'active' ? 'btn-danger' : 'btn-primary'}`}
                        onClick={async () => {
                          await runAction(
                            'admin.user.toggle_status',
                            { userId: u.id, status: u.status === 'active' ? 'disabled' : 'active' },
                            { toastMessage: u.status === 'active' ? '已停用账号' : '已启用账号' }
                          );
                          await loadAdminData();
                        }}
                      >
                        {u.status === 'active' ? '停用' : '启用'}
                      </button>
                    </div>
                  ) : null}
                </div>

                {/* Per-user Module Switches + AI Policy */}
                <div className="form-row-2 admin-policy-grid">
                  <div className="admin-policy-cell">
                    <div className="settings-row-info">
                      <div className="settings-row-title">功能模块电闸</div>
                    </div>
                    <div className="toolbar-group">
                      {(
                        [
                          ['calendar', '日历'],
                          ['news', '新闻'],
                          ['learning', '一知'],
                          ['apps', '导航'],
                        ] as const
                      ).map(([flagKey, label]) => (
                        <label key={flagKey} className="toolbar-group small">
                          <span>{label}</span>
                          <IosSwitch
                            checked={Boolean(u.moduleFlags[flagKey])}
                            disabled={!canEditThis}
                            ariaLabel={`${u.username} ${label} 开关`}
                            onChange={async (checked) => {
                              await runAction(
                                'admin.user.set_policy',
                                { userId: u.id, moduleFlags: { [flagKey]: checked } },
                                { toastMessage: `已更新 ${u.username} 模块权限` }
                              );
                              await loadAdminData();
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="admin-policy-cell">
                    <div className="settings-row-info">
                      <div className="settings-row-title">AI 对话与配额</div>
                      <div className="settings-row-desc">
                        {isTargetSuper
                          ? '宿主机记忆与文档：超管专属'
                          : '宿主机记忆与文档：已强制关闭隔离'}
                      </div>
                    </div>
                    <div className="toolbar-group">
                      <IosSwitch
                        checked={Boolean(u.aiPolicy.chat)}
                        disabled={!canEditThis}
                        ariaLabel={`${u.username} AI 对话开关`}
                        onChange={async (checked) => {
                          await runAction(
                            'admin.user.set_policy',
                            { userId: u.id, aiPolicy: { chat: checked } },
                            { toastMessage: `已更新 ${u.username} AI 权限` }
                          );
                          await loadAdminData();
                        }}
                      />
                      <select
                        className="select select-sm tabular-nums"
                        disabled={!canEditThis}
                        aria-label={`${u.username} 每日 AI 限额`}
                        value={String(u.aiPolicy.dailyLimit ?? 100)}
                        onChange={async (e) => {
                          await runAction(
                            'admin.user.set_policy',
                            { userId: u.id, aiPolicy: { dailyLimit: Number(e.target.value) } },
                            { toastMessage: '每日配额已更新' }
                          );
                          await loadAdminData();
                        }}
                      >
                        <option value="20">20 次/日</option>
                        <option value="50">50 次/日</option>
                        <option value="100">100 次/日</option>
                        <option value="300">300 次/日</option>
                        <option value="1000">1000 次/日</option>
                      </select>
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* Collapsible Audit Logs (default collapsed <details>) */}
      <details className="audit-details">
        <summary>系统操作审计日志（最近 {auditLogs.length} 条）</summary>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作者</th>
                <th>渠道</th>
                <th>动作</th>
                <th>摘要</th>
                <th>结果</th>
              </tr>
            </thead>
            <tbody>
              {auditLogs.map((log) => (
                <tr key={log.id}>
                  <td className="tabular-nums small muted">
                    {log.created_at.slice(0, 19).replace('T', ' ')}
                  </td>
                  <td className="small">{log.actor_id}</td>
                  <td>
                    <span className="pill">{log.via}</span>
                  </td>
                  <td className="small">{log.action_name}</td>
                  <td className="small">{log.summary_zh}</td>
                  <td>
                    <span className={`pill ${log.ok ? 'pill-green' : 'pill-red'}`}>
                      {log.ok ? '成功' : '拦截'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      {/* Create User Modal */}
      {createOpen ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建账号">
          <div className="modal-card">
            <div className="modal-head">
              <h3 className="modal-title">新建账号</h3>
              <button type="button" className="icon-btn" onClick={() => setCreateOpen(false)}>
                ✕
              </button>
            </div>
            <form className="form-grid" onSubmit={handleCreateUser}>
              <div>
                <label className="field-label" htmlFor="adm-u">
                  用户名
                </label>
                <input
                  id="adm-u"
                  className="input"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="field-label" htmlFor="adm-d">
                  显示名称
                </label>
                <input
                  id="adm-d"
                  className="input"
                  value={newDisplayName}
                  onChange={(e) => setNewDisplayName(e.target.value)}
                  placeholder="选填"
                />
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="adm-p">
                    初始密码（至少 6 位）
                  </label>
                  <input
                    id="adm-p"
                    className="input"
                    type="password"
                    minLength={6}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="adm-r">
                    角色
                  </label>
                  <select
                    id="adm-r"
                    className="select"
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value as SystemRole)}
                  >
                    <option value="member">普通成员</option>
                    <option value="guest">访客（仅共享项目）</option>
                    <option value="admin">管理员</option>
                    {isSuperCapable ? (
                      <option value="super_admin">超级管理员</option>
                    ) : null}
                  </select>
                </div>
              </div>
              <div className="modal-foot">
                <button type="button" className="btn" onClick={() => setCreateOpen(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary">
                  确认创建
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Reset Password Modal */}
      {resetTarget ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="重置密码">
          <div className="modal-card">
            <div className="modal-head">
              <h3 className="modal-title">重置密码 · @{resetTarget.username}</h3>
              <button type="button" className="icon-btn" onClick={() => setResetTarget(null)}>
                ✕
              </button>
            </div>
            <form className="form-grid" onSubmit={handleResetPassword}>
              <div>
                <label className="field-label" htmlFor="adm-rp">
                  新密码（至少 6 位，重置后原会话将立即失效）
                </label>
                <input
                  id="adm-rp"
                  className="input"
                  type="password"
                  minLength={6}
                  value={resetPwd}
                  onChange={(e) => setResetPwd(e.target.value)}
                  required
                />
              </div>
              <div className="modal-foot">
                <button type="button" className="btn" onClick={() => setResetTarget(null)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary">
                  确认重置
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
