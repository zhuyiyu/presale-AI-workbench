import React, { useMemo, useState } from 'react';
import type { AppNavLink } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

/**
 * Clean, generic self-hosted defaults (multi-endpoint: wan 主入口 / lan 局域网 / tailnet).
 * Saved `settings.apps` is always authoritative and is never overwritten by these defaults.
 */
const DEFAULT_APPS: AppNavLink[] = [
  {
    id: 'app_notes',
    name: '知识库 / 笔记',
    url: '',
    wan: '',
    lan: '',
    category: '知识与文档',
    desc: '个人知识库与双链文档（示例入口）',
    enabled: true,
    builtin: true,
  },
  {
    id: 'app_ai',
    name: 'AI 协同台',
    url: '',
    wan: '',
    lan: '',
    category: '知识与文档',
    desc: '本地大模型客户端入口',
    enabled: true,
    builtin: true,
  },
  {
    id: 'app_vault',
    name: '密码库',
    url: '',
    wan: '',
    lan: '',
    category: '基础设施',
    desc: '自建密码与凭据管理器',
    enabled: true,
    builtin: true,
  },
  {
    id: 'app_ssh',
    name: 'SSH 控制台',
    url: '',
    wan: '',
    tailnet: '',
    category: '基础设施',
    desc: '多主机监控与 SSH 控制台',
    enabled: true,
    builtin: true,
  },
];

interface AppDraft {
  id: string;
  name: string;
  icon: string;
  category: string;
  desc: string;
  wan: string;
  lan: string;
  tailnet: string;
  builtin: boolean;
}

const EMPTY_DRAFT: AppDraft = {
  id: '',
  name: '',
  icon: '🔗',
  category: '常用工具',
  desc: '',
  wan: '',
  lan: '',
  tailnet: '',
  builtin: false,
};

function safeHttpUrl(url: string | undefined): string {
  const v = (url ?? '').trim();
  return /^https?:\/\//i.test(v) ? v : '';
}

interface AppLinkButton {
  label: string;
  url: string;
  primary: boolean;
}

function appLinkButtons(app: AppNavLink): AppLinkButton[] {
  const links: AppLinkButton[] = [];
  const wan = safeHttpUrl(app.wan) || safeHttpUrl(app.url);
  const lan = safeHttpUrl(app.lan);
  const tailnet = safeHttpUrl(app.tailnet);
  if (wan) links.push({ label: '主入口', url: wan, primary: true });
  if (lan) links.push({ label: '局域网', url: lan, primary: false });
  if (tailnet) links.push({ label: 'Tailnet', url: tailnet, primary: false });
  return links;
}

export function AppsView() {
  const { settings, runAction, showToast } = useWorkbench();
  const [draft, setDraft] = useState<AppDraft | null>(null);

  const appLinks = useMemo<AppNavLink[]>(() => {
    const raw = settings.apps;
    if (Array.isArray(raw) && raw.length > 0) {
      return raw as AppNavLink[];
    }
    return DEFAULT_APPS;
  }, [settings.apps]);

  const hiddenCount = appLinks.filter((a) => a.hidden).length;
  const visibleLinks = appLinks.filter((a) => !a.hidden);

  const persistApps = async (next: AppNavLink[], toastMessage: string) => {
    await runAction('user.settings.update', { key: 'apps', value: next }, { toastMessage });
  };

  const openEdit = (app: AppNavLink) =>
    setDraft({
      id: app.id,
      name: app.name,
      icon: app.icon || '🔗',
      category: app.category || '常用工具',
      desc: app.desc || '',
      wan: app.wan ?? app.url ?? '',
      lan: app.lan ?? '',
      tailnet: app.tailnet ?? '',
      builtin: Boolean(app.builtin),
    });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) {
      showToast('请填写应用名称', 'error');
      return;
    }
    const wan = draft.wan.trim();
    const lan = draft.lan.trim();
    const tailnet = draft.tailnet.trim();
    if (!wan && !lan && !tailnet) {
      showToast('请至少填写一个有效链接', 'error');
      return;
    }
    for (const u of [wan, lan, tailnet]) {
      if (u && !/^https?:\/\//i.test(u)) {
        showToast('链接仅支持 http:// 或 https:// 协议', 'error');
        return;
      }
    }
    const fields = {
      name,
      icon: draft.icon.trim() || '🔗',
      category: draft.category.trim() || '常用工具',
      desc: draft.desc.trim(),
      wan,
      lan,
      tailnet,
      url: wan || lan || tailnet,
      enabled: true,
    };
    if (draft.id) {
      await persistApps(
        appLinks.map((x) => (x.id === draft.id ? { ...x, ...fields } : x)),
        '链接已更新'
      );
    } else {
      const item: AppNavLink = { id: `app_${Date.now()}`, ...fields, builtin: false };
      await persistApps([...appLinks, item], '已添加自定义链接');
    }
    setDraft(null);
  };

  const handleRemove = async (app: AppNavLink) => {
    if (app.builtin) {
      await persistApps(
        appLinks.map((x) => (x.id === app.id ? { ...x, hidden: true } : x)),
        `已隐藏「${app.name}」`
      );
    } else {
      await persistApps(
        appLinks.filter((x) => x.id !== app.id),
        `已移除「${app.name}」`
      );
    }
  };

  const handleRestoreHidden = async () => {
    await persistApps(
      appLinks.map((x) => (x.hidden ? { ...x, hidden: false } : x)),
      `已恢复 ${hiddenCount} 个隐藏入口`
    );
  };

  const patchDraft = (patch: Partial<AppDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  return (
    <div className="section-stack">
      <div className="apps-bar toolbar">
        <span className="muted small">常用入口 · 共 {visibleLinks.length} 项</span>
        <div className="apps-bar-actions toolbar-group">
          {hiddenCount > 0 ? (
            <button
              type="button"
              className="btn small ghost"
              onClick={() => void handleRestoreHidden()}
            >
              恢复已隐藏（{hiddenCount}）
            </button>
          ) : null}
          <button
            type="button"
            className="btn small primary"
            onClick={() => setDraft({ ...EMPTY_DRAFT })}
          >
            + 添加链接
          </button>
        </div>
      </div>

      {visibleLinks.length === 0 ? (
        <div className="empty-state">
          <strong>暂无展示中的应用</strong>
        </div>
      ) : (
        <div className="apps-grid card-grid-2">
          {visibleLinks.map((app) => {
            const links = appLinkButtons(app);
            const catLabel = app.category === 'core' ? '核心应用' : app.category || '应用';
            return (
              <article key={app.id} className="app-card card section-stack hover-host">
                <div className="app-card-top toolbar-group">
                  <span className="app-icon icon-btn" aria-hidden="true">
                    {app.icon || '▦'}
                  </span>
                  <div className="app-card-heading task-body">
                    <div className="app-name card-title">{app.name || app.id || '未命名应用'}</div>
                    <div className="app-cat muted small">
                      {catLabel}
                      {app.builtin ? '' : ' · 自定义'}
                    </div>
                  </div>
                  <div className="app-card-ops hover-actions">
                    <button
                      type="button"
                      className="app-op-btn btn small ghost"
                      title="编辑"
                      onClick={() => openEdit(app)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="app-op-btn btn small ghost"
                      title={app.builtin ? '隐藏' : '删除'}
                      onClick={() => void handleRemove(app)}
                    >
                      {app.builtin ? '隐藏' : '删除'}
                    </button>
                  </div>
                </div>
                <div className="app-desc muted small">{app.desc || ''}</div>
                <div className="app-links toolbar-group">
                  {links.length > 0 ? (
                    links.map((link) => (
                      <a
                        key={link.label}
                        className={`app-link btn small${link.primary ? ' primary-link' : ''}`}
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {link.label} ↗
                      </a>
                    ))
                  ) : (
                    <span className="muted small">暂无可用入口</span>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {draft ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={draft.id ? '编辑应用链接' : '添加自定义链接'}
        >
          <div className="modal-card modal-card-wide">
            <div className="modal-head">
              <h3 className="modal-title">{draft.id ? '编辑应用链接' : '添加自定义链接'}</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setDraft(null)}
                aria-label="关闭"
              >
                ✕
              </button>
            </div>
            <form className="form-grid" onSubmit={(e) => void handleSubmit(e)}>
              <div className="muted small">保存在工作台设置，不做网络探测</div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="app-name">
                    名称 *
                  </label>
                  <input
                    id="app-name"
                    className="input"
                    value={draft.name}
                    onChange={(e) => patchDraft({ name: e.target.value })}
                    placeholder="如：本地文档整理"
                    maxLength={80}
                    required
                    autoFocus
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="app-icon">
                    图标 Emoji
                  </label>
                  <input
                    id="app-icon"
                    className="input"
                    value={draft.icon}
                    onChange={(e) => patchDraft({ icon: e.target.value })}
                    placeholder="🔗"
                    maxLength={8}
                  />
                </div>
              </div>
              <div>
                <label className="field-label" htmlFor="app-cat">
                  分组
                </label>
                <input
                  id="app-cat"
                  className="input"
                  value={draft.category}
                  onChange={(e) => patchDraft({ category: e.target.value })}
                  placeholder="核心应用 / 常用工具"
                  maxLength={40}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="app-wan">
                  主链接 (https:// 或 http://)
                </label>
                <input
                  id="app-wan"
                  className="input"
                  value={draft.wan}
                  onChange={(e) => patchDraft({ wan: e.target.value })}
                  placeholder="https://example.com"
                  maxLength={500}
                />
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="app-lan">
                    局域网链接（可选）
                  </label>
                  <input
                    id="app-lan"
                    className="input"
                    value={draft.lan}
                    onChange={(e) => patchDraft({ lan: e.target.value })}
                    placeholder="http://内网IP:port"
                    maxLength={500}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="app-tailnet">
                    Tailnet 链接（可选）
                  </label>
                  <input
                    id="app-tailnet"
                    className="input"
                    value={draft.tailnet}
                    onChange={(e) => patchDraft({ tailnet: e.target.value })}
                    placeholder="https://host.example.com:port"
                    maxLength={500}
                  />
                </div>
              </div>
              <div>
                <label className="field-label" htmlFor="app-desc">
                  简介 / 备注
                </label>
                <input
                  id="app-desc"
                  className="input"
                  value={draft.desc}
                  onChange={(e) => patchDraft({ desc: e.target.value })}
                  placeholder="简要说明用途"
                  maxLength={200}
                />
              </div>
              <div className="modal-foot">
                <button type="button" className="btn" onClick={() => setDraft(null)}>
                  取消
                </button>
                <button type="submit" className="btn primary">
                  {draft.id ? '保存链接' : '添加链接'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
