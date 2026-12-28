import React, { useEffect, useMemo, useState } from 'react';
import { MarkdownView } from '../components/MarkdownView';
import { apiFetch } from '../lib/api';
import type { NewsArticleItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

type NewsFilter = 'all' | 'later' | 'favorite' | 'archived';
type NewsSort = 'recommended' | 'latest' | 'hot';
type BilingualMode = 'compare' | 'translation' | 'original';

type NewsArticleExt = NewsArticleItem & {
  titleZh?: string;
  originalTitle?: string;
  translation?: string;
};

const DEFAULT_CATEGORIES = ['科技与职业', '兴趣与生活', '全球与社会', '财经与商业'];

const SORT_OPTIONS: Array<{ id: NewsSort; label: string }> = [
  { id: 'recommended', label: '推荐' },
  { id: 'latest', label: '最新' },
  { id: 'hot', label: '热门' },
];

const FILTERS: Array<{ id: NewsFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'later', label: '稍后阅读' },
  { id: 'favorite', label: '已收藏' },
  { id: 'archived', label: '已入知识库' },
];

function safeHttpUrl(url: string | undefined): string | null {
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

function formatTime(iso: string): string {
  return iso ? iso.slice(0, 16).replace('T', ' ') : '';
}

export function NewsView() {
  const { newsItems, refreshSlice, showToast } = useWorkbench();
  const [category, setCategory] = useState('全部');
  const [filter, setFilter] = useState<NewsFilter>('all');
  const [sort, setSort] = useState<NewsSort>('recommended');
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [chatInput, setChatInput] = useState('');
  const [chatSending, setChatSending] = useState(false);
  const [chatError, setChatError] = useState('');
  const [bilingualMode, setBilingualMode] = useState<BilingualMode>('compare');

  const categories = useMemo(() => {
    const set = new Set<string>(['全部', ...DEFAULT_CATEGORIES]);
    for (const n of newsItems) {
      if (n.category) set.add(n.category);
    }
    return [...set];
  }, [newsItems]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = newsItems.filter((n) => {
      if (category !== '全部' && n.category !== category) return false;
      if (filter === 'later' && !n.later) return false;
      if (filter === 'favorite' && !n.favorite) return false;
      if (filter === 'archived' && !n.archived) return false;
      if (q) {
        const hay = `${n.title} ${n.summary ?? ''} ${n.overview ?? ''} ${n.source ?? ''} ${(n.tags ?? []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (sort === 'latest') {
      return [...list].sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
    }
    if (sort === 'hot') {
      return [...list].sort(
        (a, b) =>
          Number(b.valueScore ?? 0) - Number(a.valueScore ?? 0) ||
          (b.publishedAt || '').localeCompare(a.publishedAt || '')
      );
    }
    return list;
  }, [newsItems, category, filter, search, sort]);

  const activeItem: NewsArticleItem | null = selectedId
    ? newsItems.find((n) => n.id === selectedId) ?? null
    : null;

  useEffect(() => {
    setNotesDraft(activeItem?.notes ?? '');
    setChatInput('');
    setChatError('');
    setBilingualMode('compare');
    // Only re-seed drafts when switching articles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const updateState = async (
    id: string,
    patch: { read?: boolean; favorite?: boolean; later?: boolean; notes?: string },
    toast?: string
  ) => {
    try {
      await apiFetch(`/api/news/${encodeURIComponent(id)}/state`, { method: 'POST', body: patch });
      await refreshSlice('news');
      if (toast) showToast(toast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存资讯状态失败', 'error');
    }
  };

  const openDetail = (item: NewsArticleItem) => {
    setSelectedId(item.id);
    if (!item.read) void updateState(item.id, { read: true });
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await apiFetch<{ added?: number; count?: number; message?: string }>(
        '/api/news/refresh',
        { method: 'POST', body: {} }
      );
      await refreshSlice('news');
      const added = res.added ?? res.count;
      showToast(
        res.message ?? (typeof added === 'number' ? `资讯已刷新，新增 ${added} 条` : '资讯已刷新')
      );
    } catch (err) {
      showToast(
        `刷新资讯失败：${err instanceof Error ? err.message : '资讯源暂不可用'}`,
        'error'
      );
    } finally {
      setRefreshing(false);
    }
  };

  const handleArchive = async (item: NewsArticleItem) => {
    try {
      await apiFetch(`/api/news/${encodeURIComponent(item.id)}/archive-note`, {
        method: 'POST',
        body: {},
      });
      await Promise.all([refreshSlice('news'), refreshSlice('notes')]);
      showToast('已存入随手记并标记入库');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '存入随手记失败', 'error');
    }
  };

  const handleChat = async (item: NewsArticleItem) => {
    const message = chatInput.trim();
    if (!message) return;
    setChatSending(true);
    setChatError('');
    try {
      const res = await apiFetch<{ reply?: string; answer?: string }>(
        `/api/news/${encodeURIComponent(item.id)}/chat`,
        { method: 'POST', body: { message } }
      );
      if (!(res.reply ?? res.answer)) throw new Error('助手未返回内容');
      setChatInput('');
      await refreshSlice('news');
    } catch (err) {
      setChatError(
        `助手暂时离线或未配置，无法回答：${err instanceof Error ? err.message : '未知错误'}。`
      );
    } finally {
      setChatSending(false);
    }
  };

  const resetFilters = () => {
    setCategory('全部');
    setFilter('all');
    setSearch('');
  };

  /* ------------------------------ In-app detail ------------------------------ */
  if (activeItem) {
    const item = activeItem;
    const ext = item as NewsArticleExt;
    const href = safeHttpUrl(item.url);
    const overview = item.overview || item.summary;
    const chat = item.chat ?? [];
    const tags = (item.tags ?? []).filter(Boolean);
    const body = (item.body ?? '').trim();
    const translation = (ext.translation ?? '').trim();
    const shownTitle = ext.titleZh || item.title;
    const originalTitle =
      ext.titleZh && ext.titleZh !== item.title ? item.title : ext.originalTitle || '';
    const hasBilingual = Boolean(body && translation);

    const bodyBlock =
      body || translation ? (
        <section className="card card-pad news-section">
          {hasBilingual ? (
            <div className="news-body-controls" role="group" aria-label="正文语言">
              <button
                type="button"
                className={`news-lang-btn${bilingualMode === 'compare' ? ' active' : ''}`}
                onClick={() => setBilingualMode('compare')}
              >
                双语对照
              </button>
              <button
                type="button"
                className={`news-lang-btn${bilingualMode === 'translation' ? ' active' : ''}`}
                onClick={() => setBilingualMode('translation')}
              >
                仅中文译文
              </button>
              <button
                type="button"
                className={`news-lang-btn${bilingualMode === 'original' ? ' active' : ''}`}
                onClick={() => setBilingualMode('original')}
              >
                仅原文
              </button>
            </div>
          ) : null}
          {hasBilingual ? (
            bilingualMode === 'translation' ? (
              <div className="news-body-single news-article-body news-body-text">
                <MarkdownView markdown={translation} />
              </div>
            ) : bilingualMode === 'original' ? (
              <div className="news-body-single news-article-body news-body-text">
                <MarkdownView markdown={body} />
              </div>
            ) : (
              <div className="news-bilingual">
                <div className="news-bilingual-col">
                  <h3>原文</h3>
                  <div className="news-article-body news-body-text">
                    <MarkdownView markdown={body} />
                  </div>
                </div>
                <div className="news-bilingual-col">
                  <h3>中文译文</h3>
                  <div className="news-article-body news-body-text">
                    <MarkdownView markdown={translation} />
                  </div>
                </div>
              </div>
            )
          ) : (
            <div className="news-body-single news-article-body news-body-text">
              <MarkdownView markdown={body || translation} />
            </div>
          )}
        </section>
      ) : null;

    return (
      <div className="news-detail">
        <div className="news-detail-top">
          <button type="button" className="btn small" onClick={() => setSelectedId(null)}>
            ← 返回资讯列表
          </button>
          <span className="muted small">新闻详情</span>
        </div>

        <article className="card card-pad news-detail-card">
          <div className="news-detail-badges">
            {item.archived ? <span className="badge badge-success">已入库</span> : null}
            {item.favorite ? <span className="badge badge-success">已收藏</span> : null}
            {item.later ? <span className="badge badge-waiting">稍后阅读</span> : null}
            {item.read ? (
              <span className="badge">已读</span>
            ) : (
              <span className="badge badge-accent">未读</span>
            )}
          </div>
          <h1 className="news-detail-title">{shownTitle}</h1>
          {originalTitle ? <div className="news-detail-original muted">{originalTitle}</div> : null}
          <div className="news-detail-meta">
            <span className="badge">{item.category}</span>
            <span>{item.source || '未知来源'}</span>
            <span>·</span>
            <time>{formatTime(item.publishedAt)}</time>
          </div>

          <div className="news-detail-actions">
            <button
              type="button"
              className="btn small"
              onClick={() =>
                void updateState(
                  item.id,
                  { later: !item.later },
                  item.later ? '已移出稍后阅读' : '已加入稍后阅读'
                )
              }
            >
              {item.later ? '已稍后读' : '稍后阅读'}
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() =>
                void updateState(
                  item.id,
                  { favorite: !item.favorite },
                  item.favorite ? '已取消收藏' : '已加入收藏'
                )
              }
            >
              {item.favorite ? '已收藏' : '收藏'}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={Boolean(item.archived)}
              onClick={() => void handleArchive(item)}
            >
              {item.archived ? '已入库' : '存入随手记'}
            </button>
            {href ? (
              <a className="btn small" href={href} target="_blank" rel="noopener noreferrer">
                原文 ↗
              </a>
            ) : (
              <span className="muted small">原文链接不可用</span>
            )}
          </div>

          {tags.length > 0 || typeof item.valueScore === 'number' ? (
            <div className="news-tags">
              {tags.map((t) => (
                <span key={t} className="news-tag">
                  {t}
                </span>
              ))}
              {typeof item.valueScore === 'number' ? (
                <span className="badge tabular-nums">价值评分 {item.valueScore}</span>
              ) : null}
            </div>
          ) : null}
        </article>

        <section className="card card-pad news-section news-overview-section">
          <div className="news-section-head">
            <h2>AI 摘要与要点</h2>
          </div>
          <div className="news-overview news-body-text">
            {overview ? (
              <MarkdownView markdown={overview} />
            ) : (
              <p className="news-overview-pending">暂无摘要</p>
            )}
            {item.analysis ? (
              <div className="ai-overview-section">
                <strong>分析</strong>
                <div>{item.analysis}</div>
              </div>
            ) : null}
          </div>
          <div className="news-overview-note">
            内容由 AI 整理，关键信息以原文为准。
          </div>
        </section>

        {bodyBlock}

        <section className="card card-pad news-section">
          <div className="news-section-head">
            <h2>个人阅读笔记</h2>
          </div>
          <textarea
            className="textarea"
            rows={3}
            value={notesDraft}
            onChange={(e) => setNotesDraft(e.target.value)}
            placeholder="记录这篇资讯对你工作的启发…"
            aria-label="阅读笔记"
          />
          <div className="news-form-actions learn-quiz-actions">
            <button
              type="button"
              className="btn small primary"
              onClick={() => void updateState(item.id, { notes: notesDraft }, '阅读笔记已保存')}
            >
              保存笔记
            </button>
          </div>
        </section>

        <section className="card card-pad news-section news-chat-section">
          <div className="news-section-head">
            <h2>围绕本文提问</h2>
            <span className="badge tabular-nums">{chat.length} 条对话</span>
          </div>
          <div className="news-chat-messages section-stack">
            {chat.map((turn, idx) => {
              const role = turn.role === 'user' ? 'user' : 'assistant';
              return (
                <div key={`${turn.createdAt}-${idx}`} className={`news-chat-msg ${role}`}>
                  <div className="news-chat-role muted small">
                    {role === 'user' ? '我' : '助手'}
                  </div>
                  <div className={`news-chat-content chat-bubble ${role}`}>
                    {role === 'assistant' ? (
                      <MarkdownView markdown={turn.content} emptyText="" />
                    ) : (
                      turn.content
                    )}
                  </div>
                </div>
              );
            })}
            {chatSending ? (
              <div className="news-chat-msg assistant">
                <div className="news-chat-role muted small">助手</div>
                <div className="news-chat-content chat-bubble assistant">正在思考…</div>
              </div>
            ) : null}
          </div>
          {chatError ? (
            <div className="news-warning" role="alert">
              {chatError}
            </div>
          ) : null}
          <form
            className="news-chat-form inline-row-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleChat(item);
            }}
          >
            <textarea
              className="textarea grow"
              rows={2}
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              placeholder="围绕本文提问…"
              aria-label="围绕本文提问"
            />
            <button
              type="submit"
              className="btn small primary"
              disabled={chatSending || !chatInput.trim()}
            >
              {chatSending ? '思考中…' : '发送'}
            </button>
          </form>
        </section>
      </div>
    );
  }

  /* --------------------------------- Feed --------------------------------- */
  return (
    <div className="news-page">
      <div className="news-status" aria-label="新闻状态">
        <div className="news-status-row">
          <div className="news-tabs" role="tablist" aria-label="资讯分类">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={category === cat}
                className={`news-tab${category === cat ? ' active' : ''}`}
                onClick={() => setCategory(cat)}
              >
                {cat}
              </button>
            ))}
          </div>
          <div className="news-status-meta muted small">
            <span>共 {filtered.length} 条</span>
          </div>
        </div>
      </div>

      <div className="news-controls">
        <div className="news-toolbar">
          <div className="news-filters" role="group" aria-label="阅读状态筛选">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={filter === f.id}
                className={`news-filter-btn${filter === f.id ? ' active' : ''}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
          <div className="news-tabs" role="tablist" aria-label="排序">
            {SORT_OPTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={sort === s.id}
                className={`news-tab${sort === s.id ? ' active' : ''}`}
                onClick={() => setSort(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <form className="news-search" role="search" onSubmit={(e) => e.preventDefault()}>
            <input
              type="search"
              id="news-search-input"
              name="q"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索标题、摘要或来源…"
              aria-label="搜索新闻"
            />
          </form>
          <button
            type="button"
            className="btn small"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? '刷新中…' : '刷新资讯'}
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <section className="card card-pad news-empty">
          <h2>暂无符合条件的新闻</h2>
          {category !== '全部' || filter !== 'all' || search.trim() ? (
            <button type="button" className="btn small" onClick={resetFilters}>
              清除筛选
            </button>
          ) : null}
        </section>
      ) : (
        <div className="news-grid">
          {filtered.map((item) => {
            const href = safeHttpUrl(item.url);
            const summary = item.overview || item.summary || '';
            const imageUrl = typeof item.imageUrl === 'string' && item.imageUrl ? item.imageUrl : '';
            return (
              <article
                key={item.id}
                className={`news-card${item.read ? ' is-read' : ''}`}
                data-news-id={item.id}
                tabIndex={0}
                aria-label={`打开新闻：${item.title}`}
                onClick={() => openDetail(item)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    openDetail(item);
                  }
                }}
              >
                <div className="news-card-main">
                  <div className="news-card-text">
                    <div className="news-card-badges">
                      {item.category ? <span className="badge">{item.category}</span> : null}
                      {item.read ? (
                        <span className="badge">已读</span>
                      ) : (
                        <span className="badge badge-accent">未读</span>
                      )}
                      {item.later ? <span className="badge badge-waiting">稍后阅读</span> : null}
                      {item.favorite ? <span className="badge badge-success">已收藏</span> : null}
                      {item.archived ? <span className="badge badge-success">已入库</span> : null}
                    </div>
                    <button
                      type="button"
                      className="news-card-title"
                      onClick={(e) => {
                        e.stopPropagation();
                        openDetail(item);
                      }}
                    >
                      {item.title}
                    </button>
                    <div className="news-card-meta">
                      <span>{item.source || '未知来源'}</span>
                      <span>·</span>
                      <time>{formatTime(item.publishedAt)}</time>
                    </div>
                    {summary ? <p className="news-card-summary">{summary}</p> : null}
                  </div>
                  {imageUrl ? (
                    <img className="news-card-thumb" src={imageUrl} alt="" loading="lazy" />
                  ) : null}
                </div>
                <div className="news-card-foot">
                  <div className="news-card-actions">
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        void updateState(
                          item.id,
                          { later: !item.later },
                          item.later ? '已移出稍后阅读' : '已加入稍后阅读'
                        );
                      }}
                    >
                      {item.later ? '已稍后读' : '稍后阅读'}
                    </button>
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        void updateState(
                          item.id,
                          { favorite: !item.favorite },
                          item.favorite ? '已取消收藏' : '已加入收藏'
                        );
                      }}
                    >
                      {item.favorite ? '已收藏' : '收藏'}
                    </button>
                  </div>
                  <div className="news-card-actions">
                    {href ? (
                      <a
                        className="btn small ghost"
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!item.read) void updateState(item.id, { read: true });
                        }}
                      >
                        原文 ↗
                      </a>
                    ) : null}
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        openDetail(item);
                      }}
                    >
                      阅读详情 →
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
