import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from '../components/MarkdownView';
import { apiFetch, todayYmdLocal } from '../lib/api';
import type { LearningDayItem, LearningNoteEntry } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

type LearningTab = 'today' | 'past' | 'records';
type Rating = '吃力' | '合适' | '轻松';

const RATINGS: Rating[] = ['吃力', '合适', '轻松'];

type QuizList = NonNullable<NonNullable<LearningDayItem['article']>['quiz']>;

interface LearningChatTurn {
  role?: string;
  content?: string;
  createdAt?: string;
}

type LearningProgressExt = LearningDayItem['progress'] & { chat?: LearningChatTurn[] };

function quizOf(item: LearningDayItem): QuizList {
  return item.article?.quiz ?? [];
}

function minutesOf(item: LearningDayItem): number | undefined {
  return item.article?.readMinutes ?? item.article?.minutes;
}

function domainOf(item: LearningDayItem): string {
  return item.article?.domain || item.article?.category || '';
}

function answeredCount(item: LearningDayItem): number {
  return Object.keys(item.progress.answers ?? {}).length;
}

function rightCount(item: LearningDayItem): number {
  const answers = item.progress.answers ?? {};
  return quizOf(item).reduce(
    (sum, q, idx) => sum + (answers[String(idx)] === q.answer ? 1 : 0),
    0
  );
}

function hasAnyProgress(item: LearningDayItem): boolean {
  const p = item.progress;
  return Boolean(
    p.read ||
      p.favorite ||
      p.skipped ||
      p.rating ||
      p.vaultSaved ||
      p.note ||
      (p.notes && p.notes.length > 0) ||
      answeredCount(item) > 0
  );
}

function safeHttpUrl(url: string | undefined): string | null {
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

function chatTurnsOf(item: LearningDayItem): LearningChatTurn[] {
  const raw = (item.progress as LearningProgressExt).chat;
  if (!Array.isArray(raw)) return [];
  return raw.filter((t): t is LearningChatTurn => Boolean(t && typeof t.content === 'string'));
}

/** V2.5 record line: 「独立✓ / 提示× / 未答 · 自评：合适」 */
function recordSummary(item: LearningDayItem): string {
  const p = item.progress;
  const ratingPart = p.rating ? ` · 自评：${p.rating}` : '';
  if (p.skipped) return `已跳过${ratingPart}`;
  const answers = p.answers ?? {};
  const hints = p.hints ?? {};
  const parts = quizOf(item).map((q, idx) => {
    const chosen = answers[String(idx)];
    if (chosen === undefined) return '未答';
    const mode = hints[String(idx)] ? '提示' : '独立';
    return `${mode}${chosen === q.answer ? '✓' : '×'}`;
  });
  if (parts.length === 0) return p.rating ? `自评：${p.rating}` : '暂无答题记录';
  return `${parts.join(' / ')}${ratingPart}`;
}

export function LearningView() {
  const { learningDays, refreshSlice, showToast } = useWorkbench();
  const today = todayYmdLocal();

  const [tab, setTab] = useState<LearningTab>('today');
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [quoteDraft, setQuoteDraft] = useState('');
  const [askText, setAskText] = useState('');
  const [asking, setAsking] = useState(false);
  const [askAnswer, setAskAnswer] = useState('');
  const [askError, setAskError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [quizPicks, setQuizPicks] = useState<Record<string, number>>({});
  const [hintShown, setHintShown] = useState<Record<string, boolean>>({});
  const askRequestSeq = useRef(0);
  const selectedDayRef = useRef<string | null>(selectedDay);
  selectedDayRef.current = selectedDay;

  const withArticle = useMemo(() => learningDays.filter((d) => d.article), [learningDays]);
  const todayItems = useMemo(
    () => withArticle.filter((d) => d.day.slice(0, 10) === today),
    [withArticle, today]
  );
  const pastItems = useMemo(
    () => withArticle.filter((d) => d.day.slice(0, 10) !== today),
    [withArticle, today]
  );
  const recordItems = useMemo(() => withArticle.filter(hasAnyProgress), [withArticle]);

  const activeItem: LearningDayItem | null = selectedDay
    ? learningDays.find((d) => d.day === selectedDay) ?? null
    : null;

  useEffect(() => {
    askRequestSeq.current += 1;
    setNoteDraft('');
    setQuoteDraft('');
    setAskText('');
    setAskAnswer('');
    setAskError('');
    setAsking(false);
    setQuizPicks({});
    setHintShown({});
  }, [selectedDay]);

  const selectDay = (next: string | null) => {
    selectedDayRef.current = next;
    setSelectedDay(next);
  };

  const saveProgress = async (day: string, patch: Record<string, unknown>) => {
    try {
      await apiFetch(`/api/learning/${encodeURIComponent(day)}/progress`, {
        method: 'POST',
        body: patch,
      });
      await refreshSlice('learning');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存学习进度失败', 'error');
    }
  };

  const openArticle = async (item: LearningDayItem) => {
    selectDay(item.day);
    if (!item.progress.read) {
      await saveProgress(item.day, { read: true });
    }
  };

  const handleRetry = async () => {
    setRetrying(true);
    try {
      const res = await apiFetch<{ message?: string }>('/api/learning/retry', {
        method: 'POST',
        body: {},
      });
      await refreshSlice('learning');
      showToast(res.message || '已触发今日一知重新生成');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重试失败，请稍后再试', 'error');
    } finally {
      setRetrying(false);
    }
  };

  const handleVault = async (item: LearningDayItem) => {
    try {
      await apiFetch(`/api/learning/${encodeURIComponent(item.day)}/vault`, {
        method: 'POST',
        body: {},
      });
      await refreshSlice('learning');
      await refreshSlice('notes');
      showToast('已存入随手记');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '存入随手记失败', 'error');
    }
  };

  const handleAsk = async (item: LearningDayItem) => {
    const question = askText.trim();
    if (!question) return;
    const requestId = ++askRequestSeq.current;
    const targetDay = item.day;
    const quote = quoteDraft;
    const stillActive = () => askRequestSeq.current === requestId && selectedDayRef.current === targetDay;
    setAsking(true);
    setAskError('');
    setAskAnswer('');
    try {
      const res = await apiFetch<{ answer?: string; reply?: string }>('/api/learning/ask', {
        method: 'POST',
        body: { day: targetDay, question, quote },
      });
      const answer = res.answer ?? res.reply ?? '';
      if (!answer) throw new Error('助手未返回内容');
      if (stillActive()) {
        setAskText('');
        setAskAnswer(answer);
      }
      await refreshSlice('learning');
    } catch (err) {
      if (stillActive()) {
        setAskError(
          `助手暂时离线或未配置，无法回答：${err instanceof Error ? err.message : '未知错误'}。可稍后重试。`
        );
      }
    } finally {
      if (stillActive()) setAsking(false);
    }
  };

  const handleSaveNote = async (item: LearningDayItem) => {
    const text = noteDraft.trim();
    if (!text) return;
    const entry: LearningNoteEntry = {
      id: `ln_${Date.now()}`,
      quote: quoteDraft || undefined,
      text,
      createdAt: new Date().toISOString(),
    };
    await saveProgress(item.day, { notes: [...(item.progress.notes ?? []), entry] });
    setNoteDraft('');
    setQuoteDraft('');
    showToast('批注已保存');
  };

  const captureQuote = () => {
    const sel = window.getSelection()?.toString().trim() ?? '';
    if (!sel) {
      showToast('请先在正文中选中要引用的文字', 'error');
      return;
    }
    setQuoteDraft(sel.slice(0, 400));
    showToast('已引用选中文字');
  };

  /* ------------------------------ Article detail ------------------------------ */
  if (activeItem && activeItem.article) {
    const art = activeItem.article;
    const progress = activeItem.progress;
    const answers = progress.answers ?? {};
    const hints = progress.hints ?? {};
    const quizList = quizOf(activeItem);
    const notes = progress.notes ?? [];
    const mins = minutesOf(activeItem) ?? 6;
    const domain = domainOf(activeItem);
    const siblingItems = learningDays.filter(
      (d) => d.article && d.day.slice(0, 10) === activeItem.day.slice(0, 10)
    );
    const chatTurns = chatTurnsOf(activeItem);

    return (
      <div className="news-detail learn-detail">
        <div className="news-detail-top">
          <button type="button" className="btn small" onClick={() => selectDay(null)}>
            ← 返回今日卡片
          </button>
          {siblingItems.length > 1 ? (
            <div className="learn-siblings" role="navigation" aria-label="今日卡片切换">
              {siblingItems.map((it, idx) => {
                const itArt = it.article;
                if (!itArt) return null;
                const label = domainOf(it) || (itArt.title.length > 12 ? `${itArt.title.slice(0, 12)}…` : itArt.title);
                return (
                  <button
                    key={it.day}
                    type="button"
                    className={`news-chip${it.day === activeItem.day ? ' active' : ''}`}
                    title={itArt.title}
                    onClick={() => void openArticle(it)}
                  >
                    <span className="learn-chip-num">0{idx + 1}</span>
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        <article className="card card-pad news-detail-card">
          <div className="news-detail-badges">
            {domain ? <span className="badge">{domain}</span> : null}
            {progress.favorite ? <span className="badge badge-success">已收藏</span> : null}
            {progress.vaultSaved ? <span className="badge badge-success">已存草稿</span> : null}
            {progress.skipped ? <span className="badge">已跳过</span> : null}
          </div>
          <h1 className="news-detail-title">{art.title}</h1>
          <div className="news-detail-meta">
            <span>{activeItem.day}</span>
            <span>·</span>
            <span>约 {mins} 分钟阅读</span>
            {progress.rating ? (
              <>
                <span>·</span>
                <span>自评：{progress.rating}</span>
              </>
            ) : null}
          </div>

          <div className="news-detail-actions learn-detail-actions">
            <button
              type="button"
              className="btn small"
              onClick={() => void saveProgress(activeItem.day, { favorite: !progress.favorite })}
            >
              {progress.favorite ? '已收藏' : '收藏'}
            </button>
            <button
              type="button"
              className="btn small"
              onMouseDown={(e) => e.preventDefault()}
              onClick={captureQuote}
            >
              批注选区
            </button>
            <button
              type="button"
              className="btn small"
              disabled={Boolean(progress.vaultSaved)}
              onClick={() => void handleVault(activeItem)}
            >
              {progress.vaultSaved ? '已入库' : '知识库草稿'}
            </button>
            {progress.skipped ? (
              <span className="badge">已跳过本篇</span>
            ) : (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => void saveProgress(activeItem.day, { skip: true })}
              >
                已学过，跳过
              </button>
            )}
          </div>

          <MarkdownView
            markdown={art.content || (art as { body?: string }).body || ''}
            className="news-article-body learn-body"
            emptyText="本篇暂无正文"
          />

          {art.sources && art.sources.length > 0 ? (
            <div className="learn-sources toolbar-group">
              {art.sources.map((s, i) => {
                const href = safeHttpUrl(s.url);
                const label = s.label || s.url || `来源 ${i + 1}`;
                return href ? (
                  <a
                    key={`${label}-${i}`}
                    className="learn-cite small"
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    来源 · {label} ↗
                  </a>
                ) : (
                  <span key={`${label}-${i}`} className="learn-cite small muted">
                    来源 · {label}
                  </span>
                );
              })}
            </div>
          ) : null}

          <section className="news-section">
            <div className="news-section-head">
              <h2>我的批注</h2>
              <span className="badge tabular-nums">{notes.length + (progress.note ? 1 : 0)} 条</span>
            </div>
            {progress.note || notes.length > 0 ? (
              <div className="md-body">
                {progress.note ? (
                  <blockquote className="md-quote">
                    <p>{progress.note}</p>
                  </blockquote>
                ) : null}
                {notes.map((n) => (
                  <blockquote key={n.id} className="md-quote">
                    {n.quote ? <p>“{n.quote}”</p> : null}
                    <p className="learn-note-val">{n.text}</p>
                    <div className="muted small tabular-nums">
                      {n.createdAt.slice(0, 16).replace('T', ' ')}
                    </div>
                  </blockquote>
                ))}
              </div>
            ) : null}
            {quoteDraft ? (
              <div className="learn-quiz-actions">
                <span className="tag-box tag-muted">
                  “{quoteDraft.slice(0, 60)}
                  {quoteDraft.length > 60 ? '…' : ''}”
                </span>
                <button type="button" className="btn small ghost" onClick={() => setQuoteDraft('')}>
                  清除引用
                </button>
              </div>
            ) : null}
            <textarea
              className="textarea"
              rows={3}
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              placeholder="写下你的项目联想或实战要点…"
              aria-label="学习批注"
            />
            <div className="learn-quiz-actions">
              <button
                type="button"
                className="btn small primary"
                disabled={!noteDraft.trim()}
                onClick={() => void handleSaveNote(activeItem)}
              >
                保存批注
              </button>
            </div>
          </section>

          {progress.skipped ? null : quizList.length > 0 ? (
            <div className="learn-quiz-wrap">
              <h2 className="learn-section-h">理解自测</h2>
              {quizList.map((q, idx) => {
                const key = String(idx);
                const chosen = answers[key];
                const answered = chosen !== undefined;
                const isCorrect = answered && chosen === q.answer;
                const assisted = Boolean(hints[key]);
                const picked = quizPicks[key];
                const prompt = q.q || q.prompt || '';
                return (
                  <section key={key} className="news-section learn-quiz-item">
                    <h3 className="learn-quiz-q">
                      {idx + 1}. {prompt}
                    </h3>
                    <div className="learn-quiz-options">
                      {q.options.map((opt, optIdx) => {
                        const right = answered && optIdx === q.answer;
                        const wrong = answered && chosen === optIdx && optIdx !== q.answer;
                        const checked = answered ? chosen === optIdx : picked === optIdx;
                        const cls = answered ? (right ? ' is-right' : wrong ? ' is-wrong' : '') : '';
                        return (
                          <label key={optIdx} className={`learn-opt${cls}`}>
                            <input
                              type="radio"
                              name={`quiz-${activeItem.day}-${idx}`}
                              checked={checked}
                              disabled={answered}
                              onChange={() => setQuizPicks((prev) => ({ ...prev, [key]: optIdx }))}
                            />
                            <span>{opt}</span>
                          </label>
                        );
                      })}
                    </div>
                    {answered ? (
                      <div className={`learn-quiz-feedback ${isCorrect ? 'ok' : 'bad'}`}>
                        <strong>
                          {isCorrect ? '回答正确' : `正确答案：${q.options[q.answer] ?? ''}`}
                        </strong>{' '}
                        <span className="muted small">· {assisted ? '使用提示' : '独立作答'}</span>
                        {q.explanation ? <p>{q.explanation}</p> : null}
                      </div>
                    ) : (
                      <div className="learn-quiz-actions">
                        {q.hint && hintShown[key] ? (
                          <p className="learn-hint small">提示：{q.hint}</p>
                        ) : q.hint ? (
                          <button
                            type="button"
                            className="btn small ghost"
                            onClick={() => setHintShown((prev) => ({ ...prev, [key]: true }))}
                          >
                            看提示
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn small primary"
                          onClick={() => {
                            const pick = quizPicks[key];
                            if (pick === undefined) {
                              showToast('请先选择答案', 'error');
                              return;
                            }
                            void saveProgress(activeItem.day, {
                              answers: { ...answers, [key]: pick },
                              hints: { ...hints, [key]: Boolean(hintShown[key]) },
                            });
                          }}
                        >
                          提交答案
                        </button>
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          ) : null}

          <div className="learn-rating-bar">
            <span className="muted small">这篇难度如何？</span>
            <div className="news-detail-actions learn-rating-btns">
              {RATINGS.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`btn small${progress.rating === r ? ' primary' : ''}`}
                  aria-pressed={progress.rating === r}
                  onClick={() =>
                    void saveProgress(activeItem.day, { rating: progress.rating === r ? '' : r })
                  }
                >
                  {progress.rating === r ? `✓ ${r}` : r}
                </button>
              ))}
            </div>
          </div>
        </article>

        <section className="card card-pad news-section learn-chat-section">
          <div className="news-section-head">
            <h2>讨论本篇</h2>
          </div>
          <div className="news-chat-messages section-stack">
            {chatTurns.length > 0 ? (
              chatTurns.map((turn, idx) => {
                const role = turn.role === 'user' ? 'user' : 'assistant';
                return (
                  <div key={`${turn.createdAt ?? ''}-${idx}`} className={`news-chat-msg ${role}`}>
                    <div className="news-chat-role muted small">
                      {role === 'user' ? '我' : '助手'}
                    </div>
                    <div className={`news-chat-content chat-bubble ${role}`}>
                      {role === 'assistant' ? (
                        <MarkdownView markdown={turn.content ?? ''} emptyText="" />
                      ) : (
                        turn.content ?? ''
                      )}
                    </div>
                  </div>
                );
              })
            ) : askAnswer ? (
              <div className="news-chat-msg assistant">
                <div className="news-chat-role muted small">助手</div>
                <div className="news-chat-content chat-bubble assistant">
                  <MarkdownView markdown={askAnswer} emptyText="" />
                </div>
              </div>
            ) : null}
            {asking ? (
              <div className="news-chat-msg assistant">
                <div className="news-chat-role muted small">助手</div>
                <div className="news-chat-content chat-bubble assistant">正在思考…</div>
              </div>
            ) : null}
          </div>
          {askError ? (
            <div className="news-warning" role="alert">
              {askError}
            </div>
          ) : null}
          <form
            className="news-chat-form inline-row-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleAsk(activeItem);
            }}
          >
            <textarea
              className="textarea grow"
              rows={2}
              value={askText}
              onChange={(e) => setAskText(e.target.value)}
              placeholder="哪里没看懂？可以让我换个例子。"
              aria-label="关于本篇的问题"
            />
            <button
              type="submit"
              className="btn small primary"
              disabled={asking || !askText.trim()}
            >
              {asking ? '思考中…' : '追问'}
            </button>
          </form>
        </section>
      </div>
    );
  }

  /* --------------------------------- List view --------------------------------- */
  const listItems = tab === 'today' ? todayItems : tab === 'past' ? pastItems : recordItems;
  const todayRow = learningDays.find((d) => d.day.slice(0, 10) === today);
  const published = todayItems.length > 0;
  const statusText = published
    ? '已发布'
    : todayRow?.status === 'failed'
      ? '生成失败'
      : '等待今日更新';
  const pendingRetry = !published;

  return (
    <div className="news-page learn-page">
      <div className="news-status">
        <div className="news-status-row">
          <div className="news-tabs" role="tablist" aria-label="每日一知视图">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'today'}
              className={`news-tab${tab === 'today' ? ' active' : ''}`}
              onClick={() => setTab('today')}
            >
              {todayItems.length > 0 ? `今日卡片（${todayItems.length}）` : '今日卡片'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'past'}
              className={`news-tab${tab === 'past' ? ' active' : ''}`}
              onClick={() => setTab('past')}
            >
              往期
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'records'}
              className={`news-tab${tab === 'records' ? ' active' : ''}`}
              onClick={() => setTab('records')}
            >
              学习记录
            </button>
          </div>
          <div className="learn-status-meta news-status-meta muted small">
            <span>{today}</span>
            <span>·</span>
            <span>{statusText}</span>
            {pendingRetry ? (
              <button
                type="button"
                className="btn small ghost"
                disabled={retrying}
                onClick={() => void handleRetry()}
              >
                {retrying ? '重试中…' : '立即重试'}
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {listItems.length === 0 ? (
        tab === 'today' ? (
          <div className="card card-pad muted">
            今天还没有生成学习卡片。{' '}
            <button
              type="button"
              className="btn small primary"
              disabled={retrying}
              onClick={() => void handleRetry()}
            >
              {retrying ? '生成中…' : '立即生成'}
            </button>
          </div>
        ) : (
          <div className="card card-pad muted">还没有历史学习记录。</div>
        )
      ) : (
        <div className="news-grid">
          {listItems.map((item) => {
            const art = item.article;
            if (!art) return null;
            const quizLen = quizOf(item).length;
            const mins = minutesOf(item) ?? 6;
            const domain = domainOf(item);
            const answered = answeredCount(item);
            const right = rightCount(item);
            const doneAll = quizLen > 0 && answered >= quizLen;

            const badges: React.ReactNode[] = [];
            if (domain) {
              badges.push(
                <span key="domain" className="badge">
                  {domain}
                </span>
              );
            }
            if (item.progress.favorite) {
              badges.push(
                <span key="favorite" className="badge badge-success">
                  已收藏
                </span>
              );
            }
            if (item.progress.skipped) {
              badges.push(
                <span key="skipped" className="badge">
                  已跳过
                </span>
              );
            } else if (doneAll) {
              badges.push(
                <span key="tested" className="badge badge-accent tabular-nums">
                  已测 {right}/{quizLen}
                </span>
              );
            } else if (item.progress.read) {
              badges.push(
                <span key="read" className="badge">
                  已读
                </span>
              );
            } else {
              badges.push(
                <span key="new" className="badge badge-accent">
                  新知
                </span>
              );
            }

            return (
              <article
                key={item.day}
                className={`news-card learn-card${item.progress.read ? ' is-read' : ''}`}
                data-day={item.day}
                tabIndex={0}
                aria-label={`打开学习卡片：${art.title}`}
                onClick={() => void openArticle(item)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void openArticle(item);
                  }
                }}
              >
                <div className="news-card-main">
                  <div className="news-card-text">
                    <div className="news-card-badges">{badges}</div>
                    <button
                      type="button"
                      className="news-card-title"
                      onClick={(e) => {
                        e.stopPropagation();
                        void openArticle(item);
                      }}
                    >
                      {art.title}
                    </button>
                    <div className="news-card-meta">
                      <span>{item.day}</span>
                      <span>·</span>
                      <span>约 {mins} 分钟</span>
                    </div>
                    {art.summary ? <p className="news-card-summary">{art.summary}</p> : null}
                    {tab === 'records' ? (
                      <div className="learn-record-line small muted">{recordSummary(item)}</div>
                    ) : null}
                  </div>
                </div>
                <div className="news-card-foot">
                  <div className="news-card-actions">
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        void openArticle(item);
                      }}
                    >
                      {item.progress.read ? '继续阅读 →' : '开始阅读 →'}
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
