import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from '../components/MarkdownView';
import { HighlightedNewsText, NewsHighlightsPanel, NewsKnowledgeArchive, VaultDraftModal, type VaultSavedDraft } from '../components/NewsKnowledgeArchive';
import { ApiError, apiFetch } from '../lib/api';
import { validateBodySelection, type NewsHighlight, type NewsKnowledgeValue } from '../lib/news-highlights';
import { quoteBodyAttrs } from '../lib/selection-quote';
import type { NewsArticleItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

type NewsFilter = 'all' | 'later' | 'favorite' | 'archived';
type NewsSort = 'recommended' | 'latest' | 'hot';
type BilingualMode = 'compare' | 'translation' | 'original';

type NewsArticleExt = NewsArticleItem & {
  titleZh?: string; originalTitle?: string; translation?: string;
  highlights?: NewsHighlight[]; vaultDraftPath?: string; vaultSavedAt?: string; knowledgeValue?: NewsKnowledgeValue | null;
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

export function isEnglishNewsBody(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const latin = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return latin >= 24 && latin >= cjk * 2;
}

export function shouldShowTranslateBodyButton(body: string, translation: string): boolean {
  return Boolean(body.trim()) && !translation.trim() && isEnglishNewsBody(body);
}

export function NewsView() {
  const { newsItems, patchNewsItem, refreshSlice, showToast, setFocusedEntity, invalidateQuoteContext } = useWorkbench();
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
  const [highlightText, setHighlightText] = useState('');
  const [highlightNote, setHighlightNote] = useState('');
  const [highlightSaving, setHighlightSaving] = useState(false);
  const [highlightError, setHighlightError] = useState('');
  const [vaultModalOpen, setVaultModalOpen] = useState(false);
  const [vaultDraft, setVaultDraft] = useState('');
  const [vaultNotice, setVaultNotice] = useState('');
  const [vaultLoading, setVaultLoading] = useState(false);
  const [vaultSaving, setVaultSaving] = useState(false);
  const [vaultError, setVaultError] = useState('');
  const [savedDraft, setSavedDraft] = useState<VaultSavedDraft | null>(null);
  const [savedLoading, setSavedLoading] = useState(false);
  const [savedError, setSavedError] = useState('');
  const [valueBusy, setValueBusy] = useState(false);
  const [valueError, setValueError] = useState('');
  const [translatingId, setTranslatingId] = useState<string | null>(null);
  const [translateError, setTranslateError] = useState('');
  const translatingRef = useRef(false);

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
    setFocusedEntity(selectedId ? { type: 'news', id: selectedId } : null);
    setNotesDraft(activeItem?.notes ?? '');
    setChatInput('');
    setChatError('');
    setBilingualMode('compare');
    setHighlightText(''); setHighlightNote(''); setHighlightSaving(false); setHighlightError('');
    setVaultModalOpen(false); setVaultDraft(''); setVaultNotice(''); setVaultLoading(false);
    setVaultSaving(false); setVaultError(''); setSavedDraft(null); setSavedLoading(false);
    setSavedError(''); setValueBusy(false); setValueError('');
    setTranslateError('');
    // Only re-seed drafts when switching articles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, setFocusedEntity]);

  useEffect(() => () => {
    setFocusedEntity(null);
  }, [setFocusedEntity]);

  const handleBilingualModeChange = (nextMode: BilingualMode) => {
    if (nextMode === bilingualMode) return;
    setBilingualMode(nextMode);
    invalidateQuoteContext();
  };

  useEffect(() => {
    if (!vaultModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeVaultModal();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [vaultModalOpen]);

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
  const handleSaveHighlight = async (itemId: string) => {
    const text = highlightText.trim();
    if (!text) { setHighlightError('请先填写摘录正文'); return; }
    setHighlightSaving(true); setHighlightError('');
    try {
      await apiFetch(`/api/news/${encodeURIComponent(itemId)}/state`, { method: 'POST', body: { addHighlight: { text, note: highlightNote.trim() } } });
      await refreshSlice('news'); setHighlightText(''); setHighlightNote(''); showToast('摘录已保存');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存摘录失败';
      setHighlightError(`保存摘录失败：${msg}`); showToast(`保存摘录失败：${msg}`, 'error');
    } finally { setHighlightSaving(false); }
  };
  const handleDeleteHighlight = async (itemId: string, highlightId: string) => {
    try {
      await apiFetch(`/api/news/${encodeURIComponent(itemId)}/state`, { method: 'POST', body: { deleteHighlightId: highlightId } });
      await refreshSlice('news'); showToast('摘录已删除');
    } catch (err) { showToast(err instanceof Error ? err.message : '删除摘录失败', 'error'); }
  };
  const captureSelection = () => {
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    const toEl = (node: Node | null): Element | null => (!node ? null : node.nodeType === 1 ? node as Element : node.parentElement);
    const anchorEl = toEl(sel?.anchorNode ?? null);
    const focusEl = toEl(sel?.focusNode ?? anchorEl);
    const scope = anchorEl?.closest('[data-news-capture-scope]') ?? null;
    const result = validateBodySelection({ text: sel ? String(sel) : '', anchorInside: Boolean(scope), focusInside: Boolean(focusEl && scope && scope.contains(focusEl)) });
    if (!result.ok) { setHighlightError(result.message); showToast(result.message, 'warning'); return; }
    setHighlightError('');
    setHighlightText(result.text);
  };
  const handleEvaluateValue = async (itemId: string) => {
    setValueBusy(true); setValueError('');
    try {
      await apiFetch<{ ok: boolean; value?: NewsKnowledgeValue }>(`/api/news/${encodeURIComponent(itemId)}/value`, { method: 'POST', body: {} });
      await refreshSlice('news'); showToast('已完成知识价值评估');
    } catch (err) {
      const status = typeof err === 'object' && err && 'status' in err ? (err as { status?: number }).status : 0;
      setValueError(status === 503 ? '助手暂时不可用，无法评估知识价值。' : `评估失败：${err instanceof Error ? err.message : '助手不可用'}`);
    } finally { setValueBusy(false); }
  };

  const handleTranslateBody = async (item: NewsArticleItem) => {
    if (translatingRef.current) return;
    translatingRef.current = true;
    setTranslatingId(item.id);
    setTranslateError('');
    try {
      const res = await apiFetch<{
        ok: boolean;
        cached?: boolean;
        translation?: string;
        titleZh?: string;
        version?: number;
      }>(`/api/news/${encodeURIComponent(item.id)}/translate`, {
        method: 'POST',
        body: {},
      });
      const nextTranslation = typeof res.translation === 'string' ? res.translation.trim() : '';
      if (!nextTranslation) {
        throw new Error('助手未返回有效译文，请稍后重试');
      }
      const nextPatch: Partial<NewsArticleItem> = {
        translation: nextTranslation,
      };
      if (typeof res.titleZh === 'string' && res.titleZh.trim()) {
        nextPatch.titleZh = res.titleZh.trim();
      }
      if (typeof res.version === 'number' && Number.isInteger(res.version) && res.version >= 1) {
        nextPatch.version = res.version;
      }
      patchNewsItem(item.id, nextPatch);
      invalidateQuoteContext();
      setBilingualMode('compare');
      showToast(res.cached ? '已加载缓存译文' : '正文已翻译为中文');
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      const code = err instanceof ApiError ? err.code : '';
      const msg =
        status === 503 || code === 'relay_offline'
          ? '助手当前离线，暂时无法翻译正文'
          : err instanceof Error && err.message
            ? err.message
            : '翻译正文失败，请稍后重试';
      setTranslateError(msg);
      showToast(msg, 'warning');
    } finally {
      translatingRef.current = false;
      setTranslatingId((cur) => (cur === item.id ? null : cur));
    }
  };
  const openVaultModal = async (itemId: string) => {
    setVaultModalOpen(true); setVaultLoading(true); setVaultError(''); setVaultDraft(''); setVaultNotice('');
    try {
      const res = await apiFetch<{ draft?: string; notice?: string }>(`/api/news/${encodeURIComponent(itemId)}/vault/draft`);
      setVaultDraft(res.draft ?? ''); setVaultNotice(res.notice ?? '');
    } catch (err) { setVaultError(err instanceof Error ? err.message : '生成草稿失败，请稍后重试'); }
    finally { setVaultLoading(false); }
  };
  const closeVaultModal = () => { setVaultModalOpen(false); setVaultError(''); setVaultSaving(false); };
  const confirmVault = async (itemId: string) => {
    if (vaultLoading || vaultSaving || !vaultDraft.trim()) return;
    setVaultSaving(true); setVaultError('');
    try {
      await apiFetch(`/api/news/${encodeURIComponent(itemId)}/vault/confirm`, { method: 'POST', body: { confirmed: true, draft: vaultDraft } });
      await refreshSlice('news'); setVaultModalOpen(false); setSavedDraft(null); showToast('已存入知识库草稿');
    } catch (err) { setVaultError(err instanceof Error ? err.message : '写入本地草稿目录失败'); }
    finally { setVaultSaving(false); }
  };
  const handleViewSaved = async (itemId: string) => {
    setSavedLoading(true); setSavedError('');
    try {
      const res = await apiFetch<{ path?: string; content?: string }>(`/api/news/${encodeURIComponent(itemId)}/vault/saved`);
      setSavedDraft({ path: res.path ?? '', content: res.content ?? '' });
    } catch (err) { setSavedDraft(null); setSavedError(err instanceof Error ? err.message : '读取已存草稿失败'); }
    finally { setSavedLoading(false); }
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
    const showTranslateBtn = shouldShowTranslateBodyButton(body, translation);
    const isTranslating = translatingId === item.id;
    const highlights = (ext.highlights ?? []) as NewsHighlight[];
    const vaultDraftPath = ext.vaultDraftPath ?? ''; const vaultSavedAt = ext.vaultSavedAt ?? '';
    const knowledgeValue = ext.knowledgeValue ?? null;
    const renderBodyText = (text: string) => highlights.length > 0 ? <HighlightedNewsText text={text} highlights={highlights} /> : <MarkdownView markdown={text} />;
    const newsQuoteAttrs = (field: 'body' | 'translation'): Record<string, string> =>
      typeof item.version === 'number' && Number.isInteger(item.version) && item.version >= 1
        ? quoteBodyAttrs({ entityType: 'news', entityId: item.id, projectId: null, field, version: item.version })
        : {};

    const bodyBlock =
      body || translation ? (
        <section className="card card-pad news-section news-body-section">
          <div className="news-section-head">
            <h2>正文</h2>
            {hasBilingual ? (
              <div className="news-body-controls" role="group" aria-label="正文语言">
                <button
                  type="button"
                  className={`news-lang-btn${bilingualMode === 'compare' ? ' active' : ''}`}
                  onClick={() => handleBilingualModeChange('compare')}
                >
                  双语对照
                </button>
                <button
                  type="button"
                  className={`news-lang-btn${bilingualMode === 'translation' ? ' active' : ''}`}
                  onClick={() => handleBilingualModeChange('translation')}
                >
                  仅中文译文
                </button>
                <button
                  type="button"
                  className={`news-lang-btn${bilingualMode === 'original' ? ' active' : ''}`}
                  onClick={() => handleBilingualModeChange('original')}
                >
                  仅原文
                </button>
              </div>
            ) : showTranslateBtn ? (
              <div className="news-body-controls">
                <button
                  type="button"
                  className="btn small news-translate-btn"
                  data-action="news-translate-body"
                  disabled={isTranslating}
                  onClick={() => void handleTranslateBody(item)}
                >
                  {isTranslating ? '翻译中…' : '翻译正文'}
                </button>
              </div>
            ) : null}
          </div>
          {translateError ? (
            <div className="news-warning news-translate-error" role="alert" data-news-translate-error="true">
              {translateError}
            </div>
          ) : null}
          {hasBilingual ? (
            bilingualMode === 'translation' ? (
              <div className="news-body-single news-article-body news-body-text" data-news-capture-scope {...newsQuoteAttrs('translation')}>
                {renderBodyText(translation)}
              </div>
            ) : bilingualMode === 'original' ? (
              <div className="news-body-single news-article-body news-body-text" data-news-capture-scope {...newsQuoteAttrs('body')}>
                {renderBodyText(body)}
              </div>
            ) : (
              <div className="news-bilingual">
                <div className="news-bilingual-col">
                  <h3>原文</h3>
                  <div className="news-article-body news-body-text" data-news-capture-scope {...newsQuoteAttrs('body')}>
                    {renderBodyText(body)}
                  </div>
                </div>
                <div className="news-bilingual-col">
                  <h3>中文译文</h3>
                  <div className="news-article-body news-body-text" data-news-capture-scope {...newsQuoteAttrs('translation')}>
                    {renderBodyText(translation)}
                  </div>
                </div>
              </div>
            )
          ) : (
            <div className="news-body-single news-article-body news-body-text" data-news-capture-scope {...newsQuoteAttrs(body ? 'body' : 'translation')}>
              {renderBodyText(body || translation)}
            </div>
          )}
        </section>
      ) : null;

    const hasActiveBadges = Boolean(item.archived || item.favorite || item.later);

    return (
      <div className="news-detail">
        <div className="news-detail-top">
          <button type="button" className="btn small news-detail-back-btn" onClick={() => setSelectedId(null)}>
            ← 返回新闻列表
          </button>
          <div className="news-detail-top-actions">
            <button
              type="button"
              className={`btn small ghost${item.favorite ? ' is-active' : ''}`}
              aria-pressed={Boolean(item.favorite)}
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
              className={`btn small ghost${item.later ? ' is-active' : ''}`}
              aria-pressed={Boolean(item.later)}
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
          </div>
        </div>

        <article className="card card-pad news-detail-card">
          {hasActiveBadges ? (
            <div className="news-detail-badges">
              {item.archived ? <span className="badge badge-success">已入库</span> : null}
              {item.favorite ? <span className="badge badge-success">已收藏</span> : null}
              {item.later ? <span className="badge badge-waiting">稍后阅读</span> : null}
            </div>
          ) : null}
          <h1 className="news-detail-title">{shownTitle}</h1>
          {originalTitle ? <div className="news-detail-original muted">{originalTitle}</div> : null}
          <div className="news-detail-meta">
            <span>{item.source || '未知来源'}</span>
            <span>·</span>
            <time className="tabular-nums">{formatTime(item.publishedAt)}</time>
            {item.category ? <span className="badge badge-info">{item.category}</span> : null}
            <span className="badge badge-muted">{item.read ? '已读' : '未读'}</span>
            {typeof item.valueScore === 'number' ? (
              <span className="badge badge-muted tabular-nums">价值评分 {item.valueScore}</span>
            ) : null}
          </div>

          <div className="news-tags">
            {tags.length > 0 ? (
              tags.map((t) => (
                <span key={t} className="news-tag">
                  {t}
                </span>
              ))
            ) : (
              <span className="muted small">暂无主题标签</span>
            )}
          </div>

          <div className="news-detail-actions">
            {href ? (
              <a className="btn small primary" href={href} target="_blank" rel="noopener noreferrer">
                查看原文
              </a>
            ) : (
              <span className="news-disabled-note">原文链接不可用，可查看已保存正文</span>
            )}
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
            <button type="button" className="btn small" onClick={() => void openVaultModal(item.id)}>
              {item.archived ? '查看草稿' : '存入 Obsidian'}
            </button>
            <button
              type="button"
              className="btn small ghost"
              disabled={Boolean(item.archived)}
              onClick={() => void handleArchive(item)}
            >
              {item.archived ? '已入库' : '存入随手记'}
            </button>
          </div>
        </article>

        <section className="card card-pad news-section news-overview-section">
          <div className="news-section-head">
            <h2>AI 概述</h2>
          </div>
          <div className="news-overview news-body-text" data-news-capture-scope>
            {overview ? (
              renderBodyText(overview)
            ) : (
              <div className="news-overview-pending" role="status">
                暂时还没有 AI 概述，可直接阅读下方正文或点击「查看原文」。
              </div>
            )}
            {item.analysis ? (
              <div className="ai-overview-section">
                <strong>分析</strong>
                <div>{item.analysis}</div>
              </div>
            ) : null}
          </div>
          <div className="news-overview-note">
            以上内容由 AI 根据已抓取资料整理，关键信息请以原文为准。
          </div>
        </section>

        <section className="card card-pad news-section news-tags-section">
          <div className="news-section-head">
            <h2>主题标签</h2>
          </div>
          {tags.length > 0 ? (
            <div className="news-tags">
              {tags.map((t) => (
                <span key={`section-${t}`} className="news-tag">
                  {t}
                </span>
              ))}
            </div>
          ) : (
            <p className="muted small news-empty-inline">暂无主题标签。</p>
          )}
        </section>

        {bodyBlock}

        <NewsHighlightsPanel
          highlights={highlights}
          text={highlightText}
          note={highlightNote}
          saving={highlightSaving}
          error={highlightError}
          onTextChange={setHighlightText}
          onNoteChange={setHighlightNote}
          onCapture={captureSelection}
          onSave={() => void handleSaveHighlight(item.id)}
          onDelete={(id) => void handleDeleteHighlight(item.id, id)}
          notesDraft={notesDraft}
          onNotesChange={setNotesDraft}
          onSaveNotes={() => void updateState(item.id, { notes: notesDraft }, '阅读笔记已保存')}
        />

        <NewsKnowledgeArchive archived={Boolean(item.archived)} vaultDraftPath={vaultDraftPath} vaultSavedAt={vaultSavedAt} knowledgeValue={knowledgeValue} valueBusy={valueBusy} valueError={valueError} savedLoading={savedLoading} savedError={savedError} savedDraft={savedDraft} onOpenVault={() => void openVaultModal(item.id)} onViewSaved={() => void handleViewSaved(item.id)} onEvaluate={() => void handleEvaluateValue(item.id)} />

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

        {vaultModalOpen ? (
          <div
            className="news-vault-modal-host"
            onMouseDown={(e) => {
              if (e.target instanceof HTMLElement && e.target.classList.contains('news-modal-backdrop')) closeVaultModal();
            }}
          >
            <VaultDraftModal draft={vaultDraft} notice={vaultNotice} saving={vaultSaving} loading={vaultLoading} error={vaultError} onDraftChange={setVaultDraft} onConfirm={() => void confirmVault(item.id)} onCancel={closeVaultModal} />
          </div>
        ) : null}
      </div>
    );
  }

  /* --------------------------------- Feed --------------------------------- */
  const unreadCount = filtered.filter((n) => !n.read).length;

  return (
    <div className="news-page">
      <section className="news-status card card-pad" aria-label="新闻状态">
        <div className="news-status-row">
          <div className="news-status-meta">
            <span>共 <strong className="tabular-nums">{filtered.length}</strong> 篇</span>
            <span className="news-dot" aria-hidden="true">·</span>
            <span>未读 <strong className="tabular-nums">{unreadCount}</strong> 篇</span>
          </div>
          <div className="news-status-actions">
            <button
              type="button"
              className="btn small primary"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? '刷新中…' : '刷新资讯'}
            </button>
          </div>
        </div>
      </section>

      <section className="news-controls" aria-label="新闻筛选与排序">
        <div className="news-controls-top">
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
        </div>
        <div className="news-toolbar">
          <div className="news-chips" role="group" aria-label="资讯分类">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                aria-pressed={category === cat}
                className={`news-chip${category === cat ? ' active' : ''}`}
                onClick={() => setCategory(cat)}
              >
                {cat}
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
            {search.trim() ? (
              <button type="button" className="btn small ghost" onClick={() => setSearch('')}>
                清除
              </button>
            ) : null}
          </form>
        </div>
      </section>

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
            const extItem = item as NewsArticleExt;
            const cardTitle = extItem.titleZh || item.title;
            const href = safeHttpUrl(item.url);
            const summary = item.overview || item.summary || '';
            const imageUrl = typeof item.imageUrl === 'string' && item.imageUrl ? item.imageUrl : '';
            return (
              <article
                key={item.id}
                className={`news-card${item.read ? ' is-read' : ''}`}
                data-news-id={item.id}
                tabIndex={0}
                aria-label={`打开新闻：${cardTitle}`}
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
                      {item.category ? <span className="badge badge-info">{item.category}</span> : null}
                      {item.read ? (
                        <span className="badge badge-muted">已读</span>
                      ) : (
                        <span className="badge badge-muted">未读</span>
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
                      {cardTitle}
                    </button>
                    <div className="news-card-meta">
                      <span>{item.source || '未知来源'}</span>
                      <span>·</span>
                      <time className="tabular-nums">{formatTime(item.publishedAt)}</time>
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
